import assert from "node:assert/strict";
import test from "node:test";
import {
  captureDenial, createSyntheticCaptureCapability, invalidateCaptureCapability, validCaptureSize, type CaptureState,
} from "../src/lib/capture-access.ts";
import { bindRegionCapture } from "../src/lib/region-capture.ts";
import { canvasPoint, cropRegion } from "../src/lib/capture-annotation.ts";

const scope = { sessionId: "session", surfaceId: "surface", grantId: "grant" };
const canvas = { width: 1600, height: 900 } as HTMLCanvasElement;
const approved: CaptureState = {
  scope, canvas, active: true, captureConsent: "allow", captureModule: "allow",
  copyModule: "allow", copyPolicy: "allow", protection: "clear",
};

test("capture requires current explicit consent and both modules plus copy policy", () => {
  assert.equal(captureDenial(scope, canvas, approved), undefined);
  const cases: Array<[Partial<CaptureState>, string]> = [
    [{ active: false }, "inactive"],
    [{ scope: { ...scope, sessionId: "other" } }, "inactive"],
    [{ scope: { ...scope, surfaceId: "other" } }, "inactive"],
    [{ scope: { ...scope, grantId: "other" } }, "inactive"],
    [{ canvas: { ...canvas } }, "inactive"],
    [{ captureConsent: "unknown" }, "consent"],
    [{ captureModule: "deny" }, "module"],
    [{ copyModule: "unknown" }, "module"],
    [{ copyPolicy: "deny" }, "policy"],
    [{ copyPolicy: "unknown" }, "policy"],
    [{ protection: "unknown" }, "protection"],
    [{ protection: "watermark" }, "watermark"],
  ];
  for (const [patch, reason] of cases) {
    assert.equal(captureDenial(scope, canvas, { ...approved, ...patch }), reason);
  }
  assert.equal(captureDenial(scope, canvas, undefined), "inactive");
});

test("same canvas cannot transfer an issued grant to a matching caller and current scope", async () => {
  let reads = 0;
  let writes = 0;
  let subscriptions = 0;
  const context = {
    clearRect() {}, save() {}, translate() {}, restore() {},
    drawImage(input: HTMLCanvasElement) { if (input === live) reads++; },
  };
  let live: HTMLCanvasElement;
  class Canvas {
    width = 32;
    height = 32;
    isConnected = true;
    get ownerDocument() { return doc; }
    getContext() { return context; }
  }
  const makeCanvas = (): HTMLCanvasElement => new Canvas() as unknown as HTMLCanvasElement;
  const doc = {
    hidden: false, createElement: makeCanvas,
    addEventListener() {}, removeEventListener() {},
    defaultView: { HTMLCanvasElement: Canvas, addEventListener() {}, removeEventListener() {} },
  };
  for (const field of ["sessionId", "surfaceId", "grantId"] as const) {
    for (const beforeBind of [true, false]) {
      const caller = { ...scope };
      const source = makeCanvas();
      live = source;
      const capability = createSyntheticCaptureCapability({
        scope: caller, canvas: source,
        current: () => ({ ...approved, scope: { ...caller }, canvas: source }),
        subscribe() { subscriptions++; return () => {}; },
      });
      if (beforeBind) caller[field] = "B";
      const capture = bindRegionCapture(makeCanvas(), caller, capability, {
        prepare: async () => () => { writes++; return undefined; },
      }, () => {});
      assert.equal(subscriptions, beforeBind ? 0 : 1);
      assert.equal(reads, beforeBind ? 0 : 1);
      reads = 0;
      caller[field] = "B";
      assert.equal(await capture.copy(""), "inactive");
      assert.equal(reads, 0);
      assert.equal(writes, 0);
      subscriptions = 0;
    }
  }
});

function suspendedCapture() {
  const privateCanvases: Canvas[] = [];
  const signals: AbortSignal[] = [];
  const commits: string[] = [];
  const reports: string[] = [];
  const listeners = new Set<() => void>();
  class Canvas {
    width = 32;
    height = 32;
    hidden = false;
    isConnected = true;
    pixel = "";
    reads = 0;
    get ownerDocument() { return doc; }
    getContext() {
      return {
        clearRect() {}, setLineDash() {}, strokeRect() {},
        drawImage: (input: Canvas) => { input.reads++; this.pixel = input.pixel; },
      };
    }
  }
  const doc = {
    hidden: false, addEventListener() {}, removeEventListener() {},
    defaultView: { HTMLCanvasElement: Canvas, addEventListener() {}, removeEventListener() {} },
    createElement() {
      const image = new Canvas();
      privateCanvases.push(image);
      return image;
    },
  };
  const live = new Canvas();
  live.pixel = "A";
  const source = live as unknown as HTMLCanvasElement;
  const capability = createSyntheticCaptureCapability({
    scope, canvas: source, current: () => ({ ...approved, canvas: source }),
    subscribe(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  });
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  function bind() {
    const target = new Canvas();
    const editor = bindRegionCapture(target as unknown as HTMLCanvasElement, scope, capability, {
      async prepare(signal) {
        signals.push(signal);
        await wait;
        return (image) => { commits.push((image as unknown as Canvas).pixel); return undefined; };
      },
    }, (reason) => {
      reports.push(reason);
      invalidateCaptureCapability(capability);
    });
    return { target, editor };
  }
  return { bind, live, signals, commits, reports, listeners, privateCanvases, finish, capability };
}

test("direct invalidation clears all previews and aborts suspended copies synchronously", async () => {
  const f = suspendedCapture();
  const bindings = [f.bind(), f.bind()];
  const copies = bindings.map(({ editor }) => editor.copy(""));
  assert.equal(f.signals.length, 2);
  invalidateCaptureCapability(f.capability);
  assert.deepEqual(f.reports, ["inactive", "inactive"]);
  assert.equal(f.listeners.size, 0);
  assert.ok(f.signals.every((signal) => signal.aborted));
  for (const image of [...bindings.map(({ target }) => target), ...f.privateCanvases]) {
    assert.deepEqual([image.hidden, image.width, image.height], [true, 0, 0]);
  }
  f.finish();
  assert.deepEqual(await Promise.all(copies), ["inactive", "inactive"]);
  assert.deepEqual(f.commits, []);
});

test("a live frame change during preparation cannot replace the preview", async () => {
  const f = suspendedCapture();
  const { target, editor } = f.bind();
  assert.equal(target.pixel, "A");
  const copy = editor.copy("");
  assert.equal(f.signals.length, 1);
  f.live.pixel = "B";
  f.finish();
  assert.equal(await copy, "copied");
  assert.deepEqual(f.commits, ["A"]);
  assert.equal(f.live.reads, 1);
  editor.dispose();
  assert.ok(f.privateCanvases.every((image) => !image.width && !image.height));
});

test("frame allocation is bounded by both edge and area", () => {
  assert.equal(validCaptureSize(4096, 1024), true);
  for (const [width, height] of [[4097, 1], [4096, 1025], [0, 20], [1.5, 20], [20, Infinity]]) {
    assert.equal(validCaptureSize(width, height), false);
  }
});

test("CSS-scaled coordinates map into frame bounds and reverse drags snap outward", () => {
  const bounds = { x: 10, y: 20, width: 80, height: 40 };
  const from = canvasPoint({ x: 50.25, y: 40.25 }, bounds, 160, 80);
  const to = canvasPoint({ x: -100, y: 24.75 }, bounds, 160, 80);
  assert.deepEqual(from, { x: 80.5, y: 40.5 });
  assert.deepEqual(to, { x: 0, y: 9.5 });
  assert.deepEqual(cropRegion(from, to), { x: 0, y: 9, width: 81, height: 32 });
  assert.deepEqual(canvasPoint({ x: 150, y: 150 }, bounds, 160, 80), { x: 160, y: 80 });
  assert.equal(cropRegion(from, { x: from.x, y: 0 }), undefined);
});
