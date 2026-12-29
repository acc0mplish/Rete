import assert from "node:assert/strict";
import { test } from "node:test";

type Harness = () => { create(mode: string): any; sandbox: any };
type NativeRect = { x: number; y: number; w: number; h: number };

export function registerViewerFitRestoreTests(harness: Harness) {
  function setup() {
    const { create, sandbox } = harness();
    const s = create("desktop");
    const settings = { width: 1920, height: 1080, scale: 100, follow: false };
    const display = { name: "virtual", index: 0, width: 1920, height: 1080, x: 0, y: 0, primary: true };
    Object.assign(sandbox, { innerWidth: 800, innerHeight: 600, setTimeout: () => 1, clearTimeout() {} });
    sandbox.store.get().nativeDecoders = ["h264"];
    Object.assign(s, {
      sid: 7, state: "live", foreground: true, interactive: true, hostPlatform: "windows",
      displays: [display], shown: [0], wantName: display.name, hostCodecs: ["h264"],
      hostEl: {
        isConnected: true, ownerDocument: { defaultView: { devicePixelRatio: 1 } },
        getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
        classList: { toggle() {} }, scrollLeft: 0, scrollTop: 0,
      },
    });
    s.settings = { ...s.settings, codec: "h264" };
    const classes = new Set<string>();
    const canvas = s.canvases[0];
    canvas.classList = { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) };
    const surfaces: Array<{ generation: number; rect: NativeRect | null }> = [];
    s.view.setNativeVideo = (generation: number, rect: NativeRect | null) => {
      surfaces.push({ generation, rect: rect && { ...rect } });
    };
    const report = (state: "ready" | "shared") =>
      s.onEvent({ type: "virtualDisplay", status: { ...settings, settings, state } });

    // Fixed zoom needs Canvas for clipping. Fit lets the native surface take over.
    s.setScaleMode("native", 1.25);
    report("ready");
    sandbox.reportFrame(0, 1920, 1080);
    assert.deepEqual([s.scaleMode, s.zoom, canvas.style.width], ["native", 1.25, "2400px"]);
    assert.equal(s.nativeRect, null, "the decoded frame at fixed zoom must use Canvas");
    assert.equal(classes.has("metal-ready"), false);
    const fixedGeneration = s.nativeGeneration;
    // The initial placeholder can fit before the decoded frame requires clipping.
    surfaces.length = 0;
    const ticket = s.viewerFitPlan();
    assert.ok(ticket);
    assert.equal(s.applyViewerFit(ticket), true);
    const active = surfaces.at(-1);
    assert.ok(active?.rect, "viewer fit must start a native surface");
    assert.equal(active.generation, fixedGeneration + 1);
    assert.equal(s.nativeGeneration, active.generation);
    assert.deepEqual(active.rect, { x: 0, y: 0, w: 1, h: 0.75 });
    s.nativeStatus(active.generation, { state: "prepared" });
    assert.equal(s.nativePrepared, true);
    assert.equal(classes.has("metal-ready"), false);
    s.nativeStatus(active.generation, { state: "ready", width: 1920, height: 1080 });
    assert.equal(classes.has("metal-ready"), true);
    assert.equal(s.nativeGeneration, active.generation);
    assert.deepEqual(s.nativeRect && { ...s.nativeRect }, active.rect);
    const readyEventCount = surfaces.length;
    return { s, canvas, classes, surfaces, active, readyEventCount, ticket, report };
  }

  function assertCanvasFallback({ s, classes, surfaces, active, readyEventCount }: ReturnType<typeof setup>) {
    assert.deepEqual(surfaces.slice(readyEventCount), [{ generation: active.generation, rect: null }],
      "restored fixed zoom must remove the native surface so Canvas can clip the frame");
    assert.equal(s.nativeRect, null);
    assert.equal(classes.has("metal-ready"), false);
  }

  test("shared virtual display conflict restores fixed zoom and reevaluates the native surface", () => {
    const fixture = setup();
    const { s, canvas, report } = fixture;
    report("shared");
    assert.equal(s.viewerFitState, "conflict");
    assert.equal(s.viewerFitTicket, null);
    assert.deepEqual([s.scaleMode, s.zoom, canvas.style.width], ["native", 1.25, "2400px"]);
    assertCanvasFallback(fixture);
  });

  test("explicit viewer fit undo falls back to Canvas at the restored fixed zoom", () => {
    const fixture = setup();
    const { s, canvas, ticket } = fixture;
    assert.equal(s.undoViewerFit(ticket), true);
    assert.deepEqual([s.scaleMode, s.zoom, canvas.style.width], ["native", 1.25, "2400px"]);
    assertCanvasFallback(fixture);
  });

  test("disconnect restores fixed zoom and removes the viewer fit native surface", () => {
    const fixture = setup();
    const { s } = fixture;
    s.dispose();
    assert.deepEqual([s.state, s.scaleMode, s.zoom, s.viewerFitTicket], ["closed", "native", 1.25, null]);
    assertCanvasFallback(fixture);
  });
}
