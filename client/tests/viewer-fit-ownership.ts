import assert from "node:assert/strict";
import { test } from "node:test";

type Harness = () => { create(mode: string): any; sandbox: any; timers: Array<() => void> };

export function registerViewerFitOwnershipTests(harness: Harness) {
  function playing(mode: "fit" | "native", zoom: number) {
    const { create, sandbox, timers } = harness();
    const s = create("desktop");
    const settings = { width: 1920, height: 1080, scale: 100, follow: false };
    const display = { name: "virtual", index: 0, width: 1920, height: 1080, x: 0, y: 0, primary: true };
    // Both restored layouts fit inside the host, so clipping cannot hide a restart.
    const host = { width: 1280, height: 800, left: 0, top: 0 };
    const pending = new Set<number>();
    let next = 1000; // Keep global timers distinct from the harness's window retry timers.
    Object.assign(sandbox, {
      innerWidth: host.width, innerHeight: host.height,
      setTimeout() { pending.add(++next); return next; },
      clearTimeout(id: number) { pending.delete(id); },
    });
    sandbox.store.get().nativeDecoders = ["h264"];
    Object.assign(s, {
      sid: 7, state: "live", foreground: true, interactive: true, hostPlatform: "windows",
      displays: [display], shown: [0], wantName: display.name, hostCodecs: ["h264"],
      hostEl: {
        isConnected: true, ownerDocument: { defaultView: { devicePixelRatio: 1 } },
        getBoundingClientRect: () => host, classList: { toggle() {} }, scrollLeft: 0, scrollTop: 0,
      },
    });
    s.settings = { ...s.settings, codec: "h264" };
    const classes = new Set<string>();
    s.canvases[0].classList = {
      add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name),
    };
    const surfaces: Array<[number, boolean]> = [];
    s.view.setNativeVideo = (id: number, rect: unknown) => surfaces.push([id, rect !== null]);
    s.setScaleMode(mode, zoom);
    s.onEvent({ type: "virtualDisplay", status: { ...settings, settings, state: "ready" } });
    sandbox.reportFrame(0, 1920, 1080);
    assert.ok(s.nativeRect, "original scale supports Metal");
    const plan = s.viewerFitPlan();
    assert.ok(plan);
    assert.equal(s.applyViewerFit(plan), true);
    const generation = s.nativeGeneration;
    assert.deepEqual(surfaces.at(-1), [generation, true]);
    s.nativeStatus(generation, { state: "prepared" });
    s.nativeStatus(generation, { state: "ready", width: 1920, height: 1080 });
    assert.equal(s.viewerFitTicket, plan);
    assert.equal(s.scaleMode, "localFit");
    assert.equal(classes.has("metal-ready"), true);
    assert.ok(pending.has(s.nativeTimeout));
    surfaces.length = 0;
    return { s, timers, pending, classes, surfaces, generation };
  }

  for (const [mode, zoom] of [["fit", 1], ["native", 0.5]] as const) {
    for (const retry of [false, true]) {
      test(`closed (retry=${retry}) restores ${mode} at ${zoom} without restarting Metal`, () => {
        const { s, timers, pending, classes, surfaces, generation } = playing(mode, zoom);
        const watchdog = s.nativeTimeout;
        s.onEvent({ type: "closed", reason: { kind: retry ? "serverLost" : "kicked" }, retry });
        assert.equal(s.state, retry ? "reconnecting" : "closed");
        assert.equal(s.sid, null);
        if (retry) assert.equal(typeof timers[s.retryTimer - 1], "function");
        assert.deepEqual([s.scaleMode, s.zoom, s.viewerFitTicket], [mode, zoom, null]);
        assert.deepEqual(surfaces, [[generation, false]], "only remove the closed channel's surface");
        assert.equal(s.nativeRect, null);
        assert.equal(s.nativePrepared, false);
        assert.equal(pending.has(watchdog), false);
        assert.equal(pending.has(s.nativeTimeout), false);
        assert.equal(s.nativeRetry, undefined);
        s.nativeStatus(generation, { state: "ready", width: 1920, height: 1080 });
        assert.equal(classes.has("metal-ready"), false);
        assert.equal(s.viewerFitPlan(), null);
        assert.deepEqual(surfaces, [[generation, false]]);
      });
    }
  }
}
