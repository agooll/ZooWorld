import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createDesktopDueTicker } from "./due-ticker.mjs";
import { ISLAND_COLLAPSED, ISLAND_EXPANDED, computeIslandBounds, createLiveIslandController, inferMimeFromFilename, parseSseEventKinds, summarizeBootstrapForIsland } from "./live-island.mjs";
import { isAllowedLocalPage, parseDesktopPreferences } from "./remote-config.mjs";
import { resolveDesktopExecutable } from "../../scripts/brand-desktop-runtime.mjs";

const desktopDir = dirname(fileURLToPath(import.meta.url));

test("computeIslandBounds centers collapsed pill and clamps expanded quick drawer inside screen workArea", () => {
  const workArea = { x: 0, y: 0, width: 1280, height: 800 };
  const initial = computeIslandBounds({ workArea, expanded: false });
  assert.equal(initial.width, ISLAND_COLLAPSED.width);
  assert.equal(initial.height, ISLAND_COLLAPSED.height);
  assert.equal(initial.y, 12);

  const nearRight = computeIslandBounds({
    workArea,
    expanded: true,
    currentBounds: { x: 1180, y: 740, width: 296, height: 50 },
  });
  assert.equal(nearRight.width, ISLAND_EXPANDED.width);
  assert.equal(nearRight.height, ISLAND_EXPANDED.height);
  assert.ok(nearRight.x + nearRight.width <= workArea.width - 8);
  assert.ok(nearRight.y + nearRight.height <= workArea.height - 8);
});

test("summarizeBootstrapForIsland aggregates active turns, bot names and pending approvals", () => {
  const summary = summarizeBootstrapForIsland({
    daemon: { online: true },
    bots: [{ id: "bot-1", name: "研究助手" }],
    threads: [
      { id: "t-1", botId: "bot-1", title: "周报总结", kind: "direct", activeTurnId: "turn-1" },
      { id: "t-2", botId: "bot-1", title: "已归档", archivedAt: 100 },
    ],
    approvals: [{ status: "pending" }, { status: "approved" }],
  });
  assert.equal(summary.daemonOnline, true);
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.activeBotName, "研究助手");
  assert.equal(summary.activeTitle, "周报总结");
  assert.equal(summary.pendingApprovals, 1);
  assert.deepEqual(summary.threads.map((t) => t.id), ["t-1"]);
});

test("remote-config allows island.html locally and parses floatingIsland preference", () => {
  assert.equal(isAllowedLocalPage(`file://${process.cwd().replace(/\\/g, "/")}/apps/desktop/island.html`, `${process.cwd()}/apps/desktop`), true);
  assert.equal(parseDesktopPreferences({}).floatingIsland, true);
  assert.equal(parseDesktopPreferences({ floatingIsland: false }).floatingIsland, false);
  assert.equal(inferMimeFromFilename("invoice.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
});

test("Zoo World desktop assets contain valid multi-size Windows .ico, PNG window icon, and tray icons", () => {
  const ico = readFileSync(join(desktopDir, "assets", "icon.ico"));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const frameCount = ico.readUInt16LE(4);
  assert.ok(frameCount >= 5, `expected multi-size ICO, got ${frameCount} frames`);

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const file of ["icon.png", "tray.png", "tray@2x.png"]) {
    const buf = readFileSync(join(desktopDir, "assets", file));
    assert.deepEqual(buf.subarray(0, 8), pngMagic, `${file} must be a valid PNG`);
  }
  const brandFavicon = readFileSync(join(desktopDir, "..", "web", "public", "brand-icon.png"));
  assert.deepEqual(brandFavicon.subarray(0, 8), pngMagic);
});

test("parseSseEventKinds extracts multiple SSE event names cleanly", () => {
  const parsed = parseSseEventKinds(
    'event: routine.upsert\ndata: {}\n\nevent: attention.notify\ndata: {"title":"Hi"}\n\n',
  );
  assert.deepEqual(parsed.kinds, ["routine.upsert", "attention.notify"]);
});

test("createDesktopDueTicker posts /api/routines/catchup with session cookie, toggles keep-awake, and dedupes OS notifications", async () => {
  let fakeNow = 100_000;
  const calls = [];
  let blockerCount = 0;
  const shownNotifications = [];

  const ticker = createDesktopDueTicker({
    getOrigin: () => "http://127.0.0.1:8787",
    getCookie: () => "session-abc",
    nowFn: () => fakeNow,
    tickMs: 20_000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 2) return { ok: false, status: 500 };
      return { ok: true, status: 200 };
    },
    powerSaveBlocker: {
      start: () => ++blockerCount,
      stop: () => {},
      isStarted: () => true,
    },
    NotificationCtor: class MockNotification {
      static isSupported() { return true; }
      constructor(opts) { this.opts = opts; }
      on() {}
      show() { shownNotifications.push(this.opts); }
    },
  });

  // 1) Active turn engages keep-awake
  assert.equal(ticker.updateKeepAwake({ activeCount: 1 }), true);
  assert.equal(blockerCount, 1);

  // 2) First tick posts authenticated catchup
  const r1 = await ticker.triggerCatchup("tick");
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8787/api/routines/catchup");
  assert.equal(calls[0].init.headers.cookie, "aster_session=session-abc");

  // 3) Immediate repeat tick inside window is throttled
  const rThrottled = await ticker.triggerCatchup("tick");
  assert.equal(rThrottled.skipped, true);

  // 4) Non-2xx response degrades gracefully without throwing
  fakeNow += 25_000;
  const rErr = await ticker.triggerCatchup("tick");
  assert.equal(rErr.ok, false);
  assert.equal(rErr.status, 500);

  // 5) Notification dedupe by key
  assert.equal(ticker.notifyAttention({ key: "k1", title: "定时完成", body: "摘要" }), true);
  assert.equal(ticker.notifyAttention({ key: "k1", title: "定时完成", body: "摘要" }), false);
  assert.equal(shownNotifications.length, 1);
});

test("createLiveIslandController passes window icon when creating floating island BrowserWindow", () => {
  const createdOptions = [];
  class FakeBrowserWindow {
    constructor(opts) {
      createdOptions.push(opts);
      this.webContents = { setWindowOpenHandler() {}, send() {}, isLoadingMainFrame: () => false };
    }
    setVisibleOnAllWorkspaces() {}
    on() {}
    once() {}
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return false; }
    isVisible() { return false; }
    showInactive() {}
    show() {}
  }
  const sentinelIcon = { isEmpty: () => false };
  const island = createLiveIslandController({
    BrowserWindow: FakeBrowserWindow,
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
    here: desktopDir,
    icon: sentinelIcon,
  });
  island.show();
  assert.equal(createdOptions.length, 1);
  assert.equal(createdOptions[0].icon, sentinelIcon);
  assert.equal(createdOptions[0].skipTaskbar, true);
});

test("resolveDesktopExecutable prefers branded ZooWorld.exe on win32 and falls back cleanly", () => {
  const rootDir = "D:/repo";
  const withBranded = resolveDesktopExecutable({
    rootDir,
    platform: "win32",
    existsFn: (target) => target.endsWith("ZooWorld.exe"),
  });
  assert.equal(withBranded, join(rootDir, "node_modules", "electron", "dist", "ZooWorld.exe"));

  const fallback = resolveDesktopExecutable({
    rootDir,
    platform: "win32",
    existsFn: () => false,
  });
  assert.equal(fallback, join(rootDir, "node_modules", "electron", "dist", "electron.exe"));
});
