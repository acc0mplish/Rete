import assert from "node:assert/strict";
import { test } from "node:test";

type Harness = () => { create(mode: string): any; sandbox: any };

export function registerViewerFitDecoderTests(harness: Harness) {
  function setup() {
    const { create, sandbox } = harness();
    const s = create("desktop");
    const settings = { width: 1920, height: 1080, scale: 100, follow: false };
    const displays = ["A", "B"].map((name, index) => ({
      name, index, width: 1920, height: 1080, x: index * 1920, y: 0, primary: index === 0,
    }));
    Object.assign(s, {
      sid: 7, state: "live", foreground: true, interactive: true, hostPlatform: "windows",
      displays, shown: [0], wantName: "A",
      hostEl: {
        isConnected: true, ownerDocument: { defaultView: { devicePixelRatio: 1 } },
        getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
        classList: { toggle() {} }, scrollLeft: 0, scrollTop: 0,
      },
    });
    s.onEvent({ type: "virtualDisplay", status: { ...settings, settings, state: "ready" } });
    assert.equal(s.viewerFitPlan(), null);
    return { s, sandbox, displays };
  }

  function repeatEmpty(s: any, events: number[]) {
    for (let i = 0; i < 2; i++) {
      s.setShown([], 0, []);
      assert.equal(s.canFitViewer, false);
      assert.equal(s.viewerFitPlan(), null);
      assert.deepEqual(events, []);
    }
  }

  function switchWebDisplay(target = 1, empty = false) {
    const { s, sandbox, displays } = setup();
    const requests: number[] = [];
    s.view.requestFrameSize = (stream: number) => requests.push(stream);
    const canvas = s.canvases[0];
    s.view.addCanvas = () => assert.fail("display switch must reuse the decoder");
    sandbox.reportFrame(0, 1920, 1080);
    const old = s.viewerFitPlan();
    assert.ok(old);
    s.setShown(displays, 0, [0]);
    assert.deepEqual(requests, []);
    assert.equal(s.canFitViewer, true);
    if (empty) repeatEmpty(s, requests);
    s.wantName = displays[target].name;
    s.setShown(displays, target, [target]);
    assert.deepEqual(requests, [0]);
    assert.equal(s.canvases[0], canvas);
    assert.equal(s.canFitViewer, false);
    s.setShown(displays, target, [target]);
    assert.deepEqual(requests, [0]);
    assert.equal(s.canFitViewer, false);
    sandbox.reportFrame(0, 1920, 1080);
    assert.equal(s.canFitViewer, true);
    assert.equal(s.applyViewerFit(old), false);
    const fresh = s.viewerFitPlan();
    assert.ok(fresh);
    assert.notEqual(fresh, old);
    assert.equal(s.applyViewerFit(fresh), true);
    assert.equal(s.undoViewerFit(old), false);
    assert.equal(s.viewerFitTicket, fresh);
    assert.equal(s.undoViewerFit(fresh), true);
  }

  test("setShown requests one fresh stream-zero size for a same-size first display switch", () => switchWebDisplay());

  function nativeSetup() {
    const { s, sandbox } = setup();
    Object.assign(sandbox, { setTimeout: () => 1, clearTimeout() {} });
    s.canvases[0].classList = { add() {}, remove() {} };
    s.view.setNativeVideo = () => {};
    Object.assign(s, {
      nativeGeneration: 2, nativeRect: { x: 0, y: 0, w: 1, h: 1 },
      settings: { codec: "h264" }, hostCodecs: ["h264"],
    });
    const generation = s.nativeGeneration;
    const first = { state: "ready", width: 1600, height: 1200 };
    s.nativeStatus(generation - 1, first);
    assert.equal(s.viewerFitPlan(), null);
    s.nativeStatus(generation, { state: "prepared" });
    assert.equal(s.viewerFitPlan(), null);
    s.nativeStatus(generation, { state: "stats", presentedFps: 30, decodeMs: 2 });
    assert.equal(s.viewerFitPlan(), null);
    return { s, sandbox, generation, first };
  }

  test("current native first frame enables viewer fit before any WebCodecs output", () => {
    const { s, generation, first } = nativeSetup();
    let notified = false;
    s.subscribe(() => { if (s.canFitViewer) notified = true; });
    s.nativeStatus(generation, first);
    const plan = s.viewerFitPlan();
    assert.ok(plan);
    assert.deepEqual([plan.width, plan.height, plan.percent], [800, 600, 50]);
    assert.equal(notified, true);
    assert.equal(s.applyViewerFit(plan), true);
    assert.equal(s.undoViewerFit(plan), true);
  });

  function switchNativeDisplay(target = 1, empty = false) {
    const { s, sandbox, generation, first } = nativeSetup();
    const displays = s.displays;
    sandbox.store.get().nativeDecoders = ["h264"];
    Object.assign(sandbox, { innerWidth: 800, innerHeight: 600 });
    s.canvases[0].getBoundingClientRect = s.hostEl.getBoundingClientRect;
    s.nativeStatus(generation, first);
    const old = s.viewerFitPlan();
    assert.ok(old);
    const starts: number[] = [];
    s.view.setNativeVideo = (id: number, rect: unknown) => {
      if (rect) starts.push(id);
    };
    const show = (index: number) => {
      s.wantName = displays[index].name;
      s.setShown(displays, index, [index]);
      s.layout();
    };
    show(0);
    assert.equal(s.canFitViewer, true);
    assert.deepEqual(starts, []);
    if (empty) repeatEmpty(s, starts);
    show(target);
    assert.equal(s.canFitViewer, false);
    // Metal only reports Ready on first frame or resize. A queued Ready still belongs to A.
    s.nativeStatus(generation, first);
    assert.equal(s.viewerFitPlan(), null, "late Ready from A must not authorize the new generation");
    assert.ok(s.nativeGeneration > generation);
    const next = s.nativeGeneration;
    show(target);
    assert.deepEqual(starts, [next]);
    s.nativeStatus(next, { state: "prepared" });
    assert.equal(s.canFitViewer, false);
    return { s, sandbox, next, first, old };
  }

  function checkNativeFrame(target = 1, empty = false) {
    const { s, next, first, old } = switchNativeDisplay(target, empty);
    s.nativeStatus(next, first);
    assert.equal(s.canFitViewer, true);
    assert.equal(s.applyViewerFit(old), false);
    assert.equal(s.applyViewerFit(s.viewerFitPlan()), true);
  }

  test("same-size first display switch waits for the new native generation without web frames", () => checkNativeFrame());

  for (const [target, name] of ["A", "B"].entries()) {
    test(`A to ${name} through repeated empty lists requests one fresh stream-zero size`, () => {
      switchWebDisplay(target, true);
    });
    test(`A to ${name} through repeated empty lists ignores late Ready and waits for the first native frame`, () => {
      checkNativeFrame(target, true);
    });
  }

  test("same-size switch recovers on a valid web frame if the new native generation fails", () => {
    const { s, sandbox, next, first } = switchNativeDisplay();
    s.nativeStatus(next, { state: "failed" });
    s.nativeStatus(next, first);
    assert.equal(s.canFitViewer, false);
    sandbox.reportFrame(0, 0, first.height);
    assert.equal(s.canFitViewer, false);
    sandbox.reportFrame(0, first.width, first.height);
    assert.equal(s.applyViewerFit(s.viewerFitPlan()), true);
  });

  test("native ready with invalid geometry cannot authorize fit", () => {
    const { s, generation, first } = nativeSetup();
    s.nativeStatus(generation, { ...first, height: 0 });
    assert.equal(s.canFitViewer, false);
    assert.equal(s.viewerFitPlan(), null);
  });

  test("native failure before first frame waits for valid WebCodecs output", () => {
    const { s, sandbox, generation, first } = nativeSetup();
    const calls: unknown[][] = [];
    s.view.setNativeVideo = (id: number, rect: unknown) => calls.push(["native", id, rect]);
    s.view.requestFrameSize = (...args: unknown[]) => calls.push(["size", ...args]);
    s.nativeStatus(generation, { state: "failed" });
    assert.equal(s.viewerFitPlan(), null);
    s.nativeStatus(generation, first);
    assert.deepEqual(calls, [["native", generation, null], ["size", 0, true]]);
    assert.equal(s.viewerFitPlan(), null);
    sandbox.reportFrame(0, 0, 1080);
    assert.equal(s.viewerFitPlan(), null);
    sandbox.reportFrame(0, 1920, 1080);
    const plan = s.viewerFitPlan();
    assert.ok(plan);
    assert.deepEqual([plan.width, plan.height, plan.percent], [800, 450, 42]);
    assert.equal(s.applyViewerFit(plan), true);
  });
}
