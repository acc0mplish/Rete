import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

const load = (name: string) => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "").replace(/\bexport\s+/g, "");

export function viewerFitSessionSource() {
  return stripTypeScriptTypes(`
    const ViewerFit = (() => { ${load("viewer-fit")}\n return ViewerFit; })();
    ${load("viewer-fit-session")}
    ${load("session")}
  `);
}

type Harness = (connect?: () => Promise<any>) => {
  event: (ev: any) => void;
  create: (mode: string) => any;
  calls: any[];
  sandbox: any;
  screenChanged?: (size: { width: number; height: number }) => void;
};
const original = { width: 1920, height: 1080, scale: 125, follow: false };
const next = { width: 2560, height: 1440, scale: 150, follow: false };

export function registerViewerFitSessionTests(harness: Harness) {
  function setup(connect?: () => Promise<any>) {
    const h = harness(connect);
    const s = h.create("desktop");
    const rect = { width: 800, height: 600, top: 0, left: 0 };
    const win = { devicePixelRatio: 1.5 };
    const display = { index: 0, name: "virtual", width: 1920, height: 1080, x: 0, y: 0, primary: true };
    h.sandbox.devicePixelRatio = win.devicePixelRatio;
    Object.assign(s, {
      sid: 7, state: "live", hostPlatform: "windows", foreground: true, interactive: true, displays: [display],
      hostEl: { isConnected: true, ownerDocument: { defaultView: win }, getBoundingClientRect: () => rect,
        classList: { toggle() {} }, scrollLeft: 0, scrollTop: 0 },
    });
    const save = { writes: 0, layouts: 0 };
    s.onDisplaySettingsChange = () => { save.writes++; };
    h.sandbox.localStorage = { setItem() { save.layouts++; } };
    const report = (state: string, settings = original) =>
      s.onEvent({ type: "virtualDisplay", status: { ...settings, state, settings } });
    const frame = (width = 1920, height = 1080) => h.sandbox.reportFrame(0, width, height);
    s.setScaleMode("native", 1.25, false);
    report("ready");
    assert.equal(s.viewerFitPlan(), null, "decoder placeholder must not authorize fit");
    frame();
    assert.equal(s.canFitViewer, true);
    return { ...h, get screenChanged() { return h.screenChanged; }, s, rect, win, display, save, report, frame };
  }

  test("viewer fit is local, uses decoded geometry, restores after viewport and stream resize", async () => {
    const { s, calls, rect, save, frame } = setup();
    const plan = s.viewerFitPlan();
    assert.ok(plan);
    assert.deepEqual([plan.width, plan.height, plan.percent], [1200, 675, 63]);
    const start = calls.length;
    assert.equal(s.applyViewerFit(plan), true);
    assert.equal(s.applyViewerFit(plan), false);
    assert.equal(s.viewerFitTicket, plan);
    assert.equal(s.scaleMode, "localFit");
    assert.equal(await s.saveMonitorLayout(), "failed");
    assert.equal(save.layouts, 0);
    rect.width = 640;
    frame(1600, 900);
    const size = s.viewerFitSize;
    assert.deepEqual([size.width, size.height, size.percent], [960, 540, 60]);
    assert.equal(s.undoViewerFit({ ...plan }), false);
    assert.equal(s.undoViewerFit(plan), true);
    assert.equal(s.undoViewerFit(plan), false);
    assert.equal(s.viewerFitState, "restored");
    assert.deepEqual([s.scaleMode, s.zoom, save.writes], ["native", 1.25, 0]);
    assert.ok(!calls.slice(start).some((c) => ["virtualDisplay", "virtualLayout"].includes(c[0])));
  });

  test("viewer fit rejects cancel, replaced approval, stale DPI, sid, and target", () => {
    const { s, display, win } = setup();
    const canceled = s.viewerFitPlan();
    s.cancelViewerFit(canceled);
    assert.equal(s.applyViewerFit(canceled), false);
    const replaced = s.viewerFitPlan();
    const oldDpi = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(replaced), false);
    win.devicePixelRatio = 2;
    assert.equal(s.applyViewerFit(oldDpi), false);
    const oldSid = s.viewerFitPlan();
    s.sid++;
    assert.equal(s.applyViewerFit(oldSid), false);
    const oldTarget = s.viewerFitPlan();
    s.displays = [{ ...display, index: 9 }];
    assert.equal(s.applyViewerFit(oldTarget), false);
  });

  test("viewer fit waits for a matching ready after remote display and layout requests", () => {
    const { s, calls, report } = setup();
    const plan = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(plan), true);
    s.configureVirtualDisplay(next);
    assert.equal(s.scaleMode, "native");
    assert.equal(s.viewerFitTicket, null);
    assert.equal(s.viewerFitState, "conflict");
    assert.equal(s.undoViewerFit(plan), false);
    assert.equal(s.viewerFitPlan(), null);
    report("ready");
    report("applying", next);
    assert.equal(s.viewerFitPlan(), null);
    report("ready", next);
    assert.ok(s.viewerFitPlan());
    const layout = (state: string) => s.onEvent({ type: "virtualLayout", status: { state, monitors: [], actual: [] } });
    layout("prepared");
    s.configureVirtualLayout([]);
    assert.ok(calls.some((c) => c[0] === "virtualLayout"));
    layout("prepared");
    assert.equal(s.viewerFitPlan(), null);
    report("ready", next);
    assert.ok(s.viewerFitPlan());
  });

  for (const state of ["failed", "scaleFailed", "deferred"]) {
    test(`viewer fit restores after an empty ${state} layout and requires a fresh ticket`, () => {
      const { s, calls, report, save } = setup();
      const layout = (state: string) => s.onEvent({ type: "virtualLayout", status: { state, monitors: [], actual: [] } });
      const start = calls.length;
      layout("prepared");
      const previous = s.viewerFitPlan();
      assert.ok(previous);
      assert.equal(s.applyViewerFit(previous), true);
      layout(state);
      assert.equal(s.viewerFitState, "conflict");
      assert.deepEqual([s.scaleMode, s.zoom, s.viewerFitTicket], ["native", 1.25, null]);
      report("ready");
      assert.equal(s.canFitViewer, false);
      assert.equal(s.viewerFitPlan(), null);
      assert.equal(s.undoViewerFit(previous), false);

      layout("ready");
      assert.equal(s.applyViewerFit(previous), false);
      const fresh = s.viewerFitPlan();
      assert.ok(fresh);
      assert.equal(s.applyViewerFit(fresh), true);
      assert.equal(s.undoViewerFit(previous), false);
      assert.equal(s.undoViewerFit(fresh), true);
      assert.deepEqual([s.scaleMode, s.zoom, save.writes, save.layouts], ["native", 1.25, 0, 0]);
      assert.ok(!calls.slice(start).some((c) => ["virtualDisplay", "virtualLayout"].includes(c[0])));
    });
  }

  test("viewer fit reconciles a latched layout conflict and preserves explicit zoom", () => {
    const { s, calls, report, save } = setup();
    const start = calls.length;
    const previous = s.viewerFitPlan();
    assert.ok(previous);
    assert.equal(s.applyViewerFit(previous), true);
    // A prior layout mismatch can remain latched after the reported layout becomes empty.
    s.virtualLayoutConflict = true;
    const ready = { type: "virtualLayout", status: { state: "ready", monitors: [], actual: [] } };
    s.onEvent(ready);
    assert.equal(s.viewerFitState, "conflict");
    assert.deepEqual([s.scaleMode, s.zoom, s.viewerFitTicket], ["native", 1.25, null]);
    assert.equal(s.canFitViewer, false);
    assert.equal(s.viewerFitPlan(), null);

    s.resetVirtualDisplays();
    report("ready");
    const fresh = s.viewerFitPlan();
    assert.ok(fresh);
    assert.equal(s.applyViewerFit(fresh), true);
    assert.equal(s.undoViewerFit(previous), false);
    s.setScaleMode("native", 1.5);
    s.virtualLayoutConflict = true;
    s.onEvent(ready);
    assert.equal(s.undoViewerFit(fresh), false);
    assert.deepEqual([s.scaleMode, s.zoom, save.writes, save.layouts], ["native", 1.5, 1, 0]);
    assert.ok(!calls.slice(start).some((c) => ["virtualDisplay", "virtualLayout"].includes(c[0])));
  });

  test("viewer fit remains unavailable during follow and after control is withdrawn", () => {
    const h = setup();
    const { s, calls, report } = h;
    const plan = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(plan), true);
    s.onEvent({ type: "viewOnly", on: true, locked: true });
    assert.deepEqual([s.scaleMode, s.zoom, s.viewerFitTicket], ["native", 1.25, null]);
    assert.equal(s.undoViewerFit(plan), false);
    s.onEvent({ type: "viewOnly", on: false, locked: false });
    report("ready");
    const follow = { ...next, follow: true };
    s.configureVirtualDisplay(follow);
    assert.equal(s.viewerFitPlan(), null);
    report("ready", follow);
    const before = calls.filter((c) => c[0] === "virtualDisplay").length;
    assert.ok(h.screenChanged);
    h.screenChanged({ width: 2880, height: 1800 });
    assert.equal(calls.filter((c) => c[0] === "virtualDisplay").length, before + 1);
    assert.equal(s.viewerFitPlan(), null);
  });

  test("explicit same-mode localFit takes ownership and persists once", () => {
    const { s, save } = setup();
    const plan = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(plan), true);
    s.setScaleMode("localFit");
    assert.equal(s.viewerFitTicket, null);
    assert.equal(s.undoViewerFit(plan), false);
    s.dispose();
    assert.deepEqual([s.scaleMode, s.zoom, save.writes], ["localFit", 1, 1]);
  });

  test("viewer fit reconnect requires a fresh same-size callback and a new ticket", async () => {
    const { s, event, display, report, frame, save } = setup(async () =>
      ({ sid: 7, resume: [], hostName: "PC", hostOs: "Windows" }));
    const previous = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(previous), true);
    await s.start();
    event({ type: "hello", hostname: "PC", os: "Windows", platform: "windows",
      displays: [display], current: 0, shown: [0], codecs: ["h264"], actions: [] });
    report("ready");
    assert.equal(s.viewerFitTicket, null);
    assert.equal(s.viewerFitPlan(), null);
    assert.equal(s.undoViewerFit(previous), false);
    frame();
    assert.equal(s.applyViewerFit(previous), false);
    const fresh = s.viewerFitPlan();
    assert.ok(fresh);
    assert.notEqual(fresh, previous);
    assert.equal(s.applyViewerFit(fresh), true);
    assert.equal(s.undoViewerFit(previous), false);
    assert.equal(s.viewerFitTicket, fresh);
    assert.equal(s.undoViewerFit(fresh), true);
    assert.deepEqual([s.scaleMode, s.zoom, save.writes], ["native", 1.25, 0]);
    s.dispose();
  });

  test("viewer fit disconnect restores its own mode and does not persist it", () => {
    const { s, save } = setup();
    const plan = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(plan), true);
    s.dispose();
    assert.deepEqual([s.scaleMode, s.zoom, save.writes], ["native", 1.25, 0]);
    assert.equal(s.viewerFitTicket, null);
    assert.equal(s.undoViewerFit(plan), false);
  });

  test("monitor layout capture rejects an intervening temporary fit even after undo", async () => {
    const { s, save } = setup();
    const pending = s.saveMonitorLayout();
    const plan = s.viewerFitPlan();
    assert.equal(s.applyViewerFit(plan), true);
    assert.equal(s.undoViewerFit(plan), true);
    assert.equal(await pending, "failed");
    assert.equal(save.layouts, 0);
  });
}
