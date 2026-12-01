import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "Installer tests require a GitHub-hosted runner");
const installer = resolve(process.argv[2]);
const root = mkdtempSync(join(process.env.RUNNER_TEMP, "modu-install-"));
const installDir = join(root, "app");
const dataDir = join(root, "library");
const binary = join(installDir, "modu.exe");
const databasePath = join(dataDir, "library.sqlite3");

function run(file, args) {
  execFileSync(file, args, { stdio: "inherit", timeout: 120_000 });
}

function powershell(command) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    timeout: 10_000,
  }).trim();
}

async function waitFor(description, probe) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = probe();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

function readState() {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const { revision, data } = database.prepare("SELECT revision, data FROM state WHERE id=1").get();
    const sources = database.prepare("SELECT data FROM sources ORDER BY id").all().map((row) => row.data);
    return { revision, ...JSON.parse(data), sources };
  } finally {
    database.close();
  }
}

async function startAndClose(previousRevision) {
  const app = spawn(binary, [], {
    cwd: dirname(binary),
    env: { ...process.env, MODU_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: join(root, "webview") },
    stdio: "inherit",
  });
  try {
    await waitFor("a responsive native window", () => {
      assert.equal(app.exitCode, null, `Modu exited with code ${app.exitCode}`);
      return powershell(`$app = Get-Process -Id ${app.pid} -ErrorAction Stop
        if ($app.MainWindowHandle -ne 0 -and $app.Responding) { 'ready' }`) === "ready";
    });
    // Native startup creates the database, but only the loaded frontend saves a new revision.
    await waitFor("the WebView2 frontend to save through native IPC", () => readState().revision > previousRevision);
    const savedRevision = readState().revision;
    powershell(`if (!(Get-Process -Id ${app.pid} -ErrorAction Stop).CloseMainWindow()) { exit 1 }`);
    await waitFor("the app to save and exit", () => app.exitCode !== null);
    assert.equal(app.exitCode, 0);
    const saved = readState();
    assert(saved.revision > savedRevision, "Closing the native window did not flush the reader");
    return saved;
  } finally {
    if (app.exitCode === null) app.kill();
  }
}

run(installer, ["/S", `/D=${installDir}`]);
assert(existsSync(binary), "The installer did not install Modu");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(powershell(`(Get-Item -LiteralPath '${binary.replaceAll("'", "''")}').VersionInfo.ProductVersion`), version);
for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  assert.deepEqual(readFileSync(join(installDir, notice)), readFileSync(notice));
}
console.log("NSIS installation, version, and bundled notices passed");

const first = await startAndClose(0);
assert(first.sources.length > 0, "The installed reader did not initialize its starter subscriptions");
// Seed the isolated library with a non-default preference before the restart.
const fixture = new DatabaseSync(databasePath);
try {
  fixture.exec("UPDATE state SET data=json_set(data,'$.preferences.locale','en') WHERE id=1");
} finally {
  fixture.close();
}
const second = await startAndClose(first.revision);
assert.equal(second.preferences.locale, "en");
assert.deepEqual(second.sources, first.sources);
console.log("Native window startup, WebView2 saves, and settings retained across restart passed");

run(join(installDir, "uninstall.exe"), ["/S"]);
await waitFor("uninstallation", () => !existsSync(binary));
assert.equal(readState().revision, second.revision, "Uninstall changed the isolated reading library");
console.log("Silent uninstallation preserved the isolated reading library");
