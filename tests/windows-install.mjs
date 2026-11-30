import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Run on a disposable Windows CI runner");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "Installer tests require a GitHub-hosted runner");
const installer = resolve(process.argv[2]);
const root = mkdtempSync(join(process.env.RUNNER_TEMP, "modu-install-"));
const installDir = join(root, "app");
const dataDir = join(root, "library");
const binary = join(installDir, "modu.exe");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));

function run(file, args) {
  execFileSync(file, args, { stdio: "inherit", timeout: 120_000 });
}

async function waitFor(description, probe) {
  let lastError;
  for (let elapsed = 0; elapsed < 60; elapsed++) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

async function start() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  const app = spawn(binary, [], {
    cwd: dirname(binary),
    env: {
      ...process.env,
      MODU_DATA_DIR: dataDir,
      WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: "inherit",
  });

  let socket;
  try {
    const page = await waitFor("the installed WebView2 page", async () => {
      assert.equal(app.exitCode, null, `Modu exited with code ${app.exitCode}`);
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1_000),
      });
      return (await response.json()).find(({ type, url }) =>
        type === "page" && /^https?:\/\/tauri\.localhost\//.test(url));
    });
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, "open", { signal: AbortSignal.timeout(10_000) });

    let nextId = 0;
    const evaluate = async (expression) => {
      const id = ++nextId;
      const reply = once(socket, "message", { signal: AbortSignal.timeout(10_000) });
      socket.send(JSON.stringify({
        id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true },
      }));
      const [event] = await reply;
      const message = JSON.parse(event.data);
      assert.equal(message.id, id);
      assert(!message.error, JSON.stringify(message.error));
      assert(!message.result.exceptionDetails, JSON.stringify(message.result.exceptionDetails));
      return message.result.result.value;
    };
    await waitFor("the subscription list to render", () => evaluate(
      "Boolean(document.querySelector('.subscription-list .source-item'))",
    ));
    return { app, socket, evaluate };
  } catch (error) {
    socket?.close();
    app.kill();
    throw error;
  }
}

async function readSession(action) {
  const session = await start();
  try {
    await action(session.evaluate);
    run("powershell.exe", [
      "-NoProfile", "-Command",
      `if (!(Get-Process -Id ${session.app.pid}).CloseMainWindow()) { exit 1 }`,
    ]);
    await waitFor("the app to save and exit", () => session.app.exitCode !== null);
    assert.equal(session.app.exitCode, 0);
  } finally {
    session.socket.close();
    if (session.app.exitCode === null) session.app.kill();
  }
}

run(installer, ["/S", `/D=${installDir}`]);
assert(existsSync(binary), "The installer did not install Modu");
for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  assert.deepEqual(readFileSync(join(installDir, notice)), readFileSync(notice));
}
console.log("NSIS installation and bundled notices passed");

await readSession(async (evaluate) => {
  const status = await evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status')");
  assert.equal(status.currentVersion, version);
  assert.equal(status.platform, "Windows");
  assert.equal(status.supported, false);
  assert.equal(await evaluate("document.documentElement.lang"), "zh-CN");

  const narrow = await evaluate("matchMedia('(max-width: 1020px)').matches");
  if (narrow) {
    await evaluate("document.querySelector('.open-nav').click()");
  }
  const settings = narrow ? ".sidebar-drawer .sidebar-settings" : ".sidebar-settings";
  await waitFor("the settings button", () => evaluate(`Boolean(document.querySelector('${settings}'))`));
  await evaluate(`document.querySelector('${settings}').click()`);
  await waitFor("interface settings", () => evaluate(
    "Boolean(document.querySelector('.interface-settings select'))",
  ));
  await evaluate(`(() => {
    const select = document.querySelector('.interface-settings select');
    select.value = 'en';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor("the language preference to take effect", () => evaluate("document.documentElement.lang === 'en'"));
  await evaluate(`Array.from(document.querySelectorAll('.settings-nav button'))
    .find((button) => button.textContent.trim() === 'About & updates').click()`);
  await waitFor("the Windows update availability message", () => evaluate(
    "document.querySelector('.update-status')?.textContent.includes('In-app updates are unavailable on this platform.')",
  ));
  assert.equal(await evaluate("Boolean(document.querySelector('.update-check'))"), false);
});

await readSession(async (evaluate) => {
  assert.equal(await evaluate("document.documentElement.lang"), "en");
});
assert(existsSync(join(dataDir, "library.sqlite3")), "The reader did not create a native library");
console.log("Installed WebView2, Windows update state, and preference persistence passed");

run(join(installDir, "uninstall.exe"), ["/S"]);
await waitFor("uninstallation", () => !existsSync(binary));
assert(existsSync(join(dataDir, "library.sqlite3")), "Uninstall removed the reading library");
console.log("Silent uninstallation passed and kept the reading library");
