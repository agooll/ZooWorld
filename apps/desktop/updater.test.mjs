import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDesktopUpdater, UPDATE_FEED } from "./updater.mjs";

class FakeUpdater extends EventEmitter {
  checks = 0; downloads = 0; installs = 0; available = true;
  setFeedURL(feed) { this.feed = feed; }
  async checkForUpdates() {
    this.checks++;
    this.emit(this.available ? "update-available" : "update-not-available", { version: "0.2.0" });
    return {};
  }
  async downloadUpdate() {
    this.downloads++;
    this.emit("download-progress", { percent: 42 });
    this.emit("update-downloaded", { version: "0.2.0" });
    return ["verified-installer.exe"];
  }
  quitAndInstall() { this.installs++; }
}
function harness(extra = {}) {
  const engine = new FakeUpdater();
  const notices = [];
  const updater = createDesktopUpdater({
    currentVersion: "0.1.0", supported: true, load: async () => engine,
    notify: (version) => notices.push(version), ...extra,
  });
  return { updater, engine, notices };
}
test("development and unsupported builds never load or install an updater", async () => {
  let loads = 0;
  const updater = createDesktopUpdater({ currentVersion: "0.1.0", supported: false, load: async () => { loads++; } });
  updater.start();
  assert.equal((await updater.check()).phase, "unsupported");
  await updater.download(); await updater.install(() => true);
  assert.equal(loads, 0);
  updater.dispose();
});
test("deduplicates checks and notices, disables automatic download and quit installation", async () => {
  const { updater, engine, notices } = harness();
  await Promise.all([updater.check(), updater.check()]);
  assert.equal(engine.checks, 1);
  assert.equal(updater.status().phase, "available");
  assert.deepEqual(engine.feed, UPDATE_FEED);
  assert.equal(engine.autoDownload, false);
  assert.equal(engine.autoInstallOnAppQuit, false);
  assert.equal(engine.allowDowngrade, false);
  assert.equal(engine.allowPrerelease, false);
  await updater.check();
  assert.deepEqual(notices, ["0.2.0"]);
  assert.equal(engine.downloads, 0);
  updater.dispose();
});
test("downloads a verified update and only installs after user confirmation and safe shutdown", async () => {
  let safe = false;
  const { updater, engine } = harness({ prepareInstall: async () => safe });
  await updater.check();
  assert.equal((await updater.download()).phase, "downloaded");
  await updater.install(() => false);
  assert.equal(engine.installs, 0);
  await updater.install(() => true);
  assert.equal(updater.status().phase, "downloaded");
  assert.equal(engine.installs, 0);
  safe = true;
  await updater.install(() => true);
  assert.equal(engine.installs, 1);
  assert.equal(updater.status().phase, "installing");
  updater.dispose();
});
test("network failures are retryable and do not initiate install", async () => {
  const { updater, engine } = harness();
  engine.checkForUpdates = async () => { throw new Error("offline"); };
  assert.equal((await updater.check()).phase, "error");
  await updater.install(() => true);
  assert.equal(engine.installs, 0);
  engine.available = false;
  engine.checkForUpdates = FakeUpdater.prototype.checkForUpdates;
  assert.equal((await updater.check()).phase, "current");
  updater.dispose();
});
test("unverified download cannot reach the installer", async () => {
  const { updater, engine } = harness();
  engine.downloadUpdate = async () => { engine.emit("update-downloaded", { version: "9.0.0" }); return []; };
  await updater.check();
  assert.equal((await updater.download()).phase, "error");
  await updater.install(() => true);
  assert.equal(engine.installs, 0);
  updater.dispose();
});
test("installer error restores services and retains downloaded update for retry", async () => {
  let recovered = 0;
  const { updater, engine } = harness({ recoverInstall: async () => { recovered++; } });
  engine.quitAndInstall = () => { engine.emit("error", new Error("installer blocked")); };
  await updater.check(); await updater.download(); await updater.install(() => true);
  assert.equal(updater.status().phase, "downloaded");
  assert.equal(recovered, 1);
  updater.dispose();
});
test("startup scheduled check runs without initiating download", async () => {
  const { updater, engine } = harness({ firstCheckMs: 5, intervalMs: 10000 });
  updater.start();
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(engine.checks, 1);
  assert.equal(engine.downloads, 0);
  updater.dispose();
});
