import assert from "node:assert/strict";
import test from "node:test";
import {
  createSyntheticCaptureCapability, invalidateCaptureCapability, type CaptureState,
} from "../src/lib/capture-access.ts";
import { bindScreenOcr, platformOcrAdapter, type OcrOptions } from "../src/lib/screen-ocr.ts";
import type { OcrView } from "../src/lib/ocr-result.ts";

const sampleText = "<b>SYNTHETIC TEXT</b>";
const region = { x: 2, y: 1, width: 4, height: 2 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fixture(patch: (options: OcrOptions) => OcrOptions = value => value) {
  const scope = { sessionId: "test", surfaceId: "sample", grantId: "grant" };
  const original = new Uint8ClampedArray(8 * 4 * 4).fill(90);
  const reads: number[][] = [];
  const images: ImageData[] = [];
  const writes: string[] = [];
  const signals: AbortSignal[] = [];
  const views: OcrView[] = [];
  const listeners = new Set<() => void>();
  const document = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const canvas = {
    width: 8, height: 4, hidden: false, ownerDocument: document,
    getContext: () => ({
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push([x, y, width, height]);
        return { data: original.slice(0, width * height * 4), width, height };
      },
    }),
  } as unknown as HTMLCanvasElement;
  let state: CaptureState = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear",
  };
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  let recognition = Promise.resolve(sampleText);
  let preparation = Promise.resolve();
  const clipboard = {
    async prepare(signal: AbortSignal) {
      signals.push(signal);
      await preparation;
      return (text: string) => { writes.push(text); return undefined; };
    },
  };
  const ocr = bindScreenOcr(patch({
    scope, capability, clipboard,
    recognizer: {
      async recognize(image, signal) {
        images.push(image);
        signals.push(signal);
        return recognition;
      },
    },
  }), view => views.push(view));
  return {
    ocr, capability, canvas, original, reads, writes, images, signals, listeners,
    view: () => views.at(-1),
    change(fields: Partial<CaptureState>, notify = true) {
      state = { ...state, ...fields };
      if (notify) for (const listener of listeners) listener();
    },
    delayRecognition() {
      const work = deferred<string>();
      recognition = work.promise;
      return work;
    },
    delayCopy() {
      const work = deferred<void>();
      preparation = work.promise;
      return work;
    },
  };
}

test("opt-in, recognizer, synthetic authority, capture consent and copy are independent gates", async () => {
  const off = fixture();
  assert.equal(await off.ocr.recognize(region), "optIn");
  const noRecognizer = fixture(options => ({ ...options, recognizer: undefined }));
  const noAuthority = fixture(options => ({ ...options, capability: undefined }));
  for (const [f, reason] of [[noRecognizer, "recognizer"], [noAuthority, "inactive"]] as const) {
    f.ocr.setOptIn(true);
    assert.equal(await f.ocr.recognize(region), reason);
    assert.deepEqual(f.reads, []);
  }
  off.ocr.setOptIn(true);
  off.change({ captureConsent: "unknown" });
  assert.equal(await off.ocr.recognize(region), "consent");
  off.change({ captureConsent: "allow", captureModule: "deny" });
  assert.equal(await off.ocr.recognize(region), "module");
  off.change({ captureModule: "allow", protection: "watermark" });
  assert.equal(await off.ocr.recognize(region), "watermark");
  assert.deepEqual(off.reads, []);
  off.change({ protection: "clear", copyPolicy: "deny" });
  assert.equal(await off.ocr.recognize({ ...region, width: 9 }), "region");
  assert.equal(await off.ocr.recognize(region), "recognized");
  assert.deepEqual(off.reads, [[2, 1, 4, 2]]);
  assert.equal(off.view()?.text, sampleText);
  assert.deepEqual(off.writes, []);
  assert.equal(await off.ocr.copy(), "clipboard");
  off.change({ copyPolicy: "allow", copyModule: "unknown" });
  assert.equal(await off.ocr.copy(), "clipboard");
  off.change({ copyModule: "allow" });
  assert.deepEqual(off.writes, []);
  assert.equal(await off.ocr.copy(), "copied");
  assert.deepEqual(off.writes, [sampleText]);
  assert.deepEqual(off.ocr.audit().slice(-2), [
    { action: "copy", decision: "refused", outcome: "clipboard" },
    { action: "copy", decision: "allowed", outcome: "copied" },
  ]);
  assert.ok(!JSON.stringify(off.ocr.audit()).includes(sampleText));
});

test("capture rechecked at completion and revoke/regrant cannot revive a pending read", async () => {
  for (const notify of [true, false]) {
    const f = fixture();
    f.ocr.setOptIn(true);
    const deferred = f.delayRecognition();
    const pending = f.ocr.recognize(region);
    f.change({ captureModule: "deny" }, notify);
    if (notify) f.change({ captureModule: "allow" });
    deferred.resolve(sampleText);
    assert.equal(await pending, "module");
    assert.equal(f.view()?.text, "");
    assert.ok(f.images[0]!.data.every(value => value === 0));
  }
});

test("copy checks capture and clipboard again before commit; late grants never copy", async () => {
  for (const [patch, reason, notify] of [
    [{ copyPolicy: "deny" }, "clipboard", true],
    [{ captureConsent: "deny" }, "consent", false],
  ] as const) {
    const f = fixture();
    f.ocr.setOptIn(true);
    assert.equal(await f.ocr.recognize(region), "recognized");
    const deferred = f.delayCopy();
    const pending = f.ocr.copy();
    f.change(patch, notify);
    if (notify) f.change({ copyPolicy: "allow" });
    deferred.resolve();
    assert.equal(await pending, reason);
    assert.deepEqual(f.writes, []);
    assert.equal(f.view()?.text, notify ? sampleText : "");
  }
});

test("cancel, invalidation and adapter failure leave the original sample visible and intact", async () => {
  for (const mode of ["cancel", "invalidate", "failure"] as const) {
    const f = fixture();
    f.ocr.setOptIn(true);
    const deferred = f.delayRecognition();
    const pending = f.ocr.recognize(region);
    if (mode === "cancel") f.ocr.cancel();
    if (mode === "invalidate") invalidateCaptureCapability(f.capability);
    deferred.reject(new Error(sampleText));
    assert.equal(await pending, { cancel: "cancelled", invalidate: "inactive", failure: "failed" }[mode]);
    assert.equal(f.view()?.text, "");
    assert.equal(f.canvas.hidden, false);
    assert.equal(f.canvas.width, 8);
    assert.ok(f.original.every(value => value === 90));
    assert.equal(f.ocr.audit().length, 1);
    assert.ok(!JSON.stringify(f.ocr.audit()).includes(sampleText));
    f.ocr.dispose();
    assert.equal(f.listeners.size, 0);
  }
});

test("the platform adapter uses the supplied local detector and discards a late result", async () => {
  const work = deferred<readonly { rawValue: string }[]>();
  const adapter = platformOcrAdapter({ detect: () => work.promise })!;
  const controller = new AbortController();
  const pending = adapter.recognize({} as ImageData, controller.signal);
  controller.abort();
  work.resolve([{ rawValue: sampleText }]);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(platformOcrAdapter(), undefined);
});
