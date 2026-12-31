import assert from "node:assert/strict";
import test from "node:test";
import {
  createSyntheticCaptureCapability,
  syntheticCaptureGrant,
  type CaptureScope,
  type CaptureState,
} from "../src/lib/capture-access.ts";
import type { OcrProfile, OcrProfileSource } from "../src/lib/ocr-profile.ts";
import { bindScreenOcr } from "../src/lib/screen-ocr.ts";
import { createHostCaptureServices, type HostCaptureGrant } from "../src/lib/session-capture-approval.ts";
import { createSessionOcrToolProvider } from "../src/lib/session-ocr-product.ts";
import { installSessionToolHost, type SessionOcrHostConfig } from "../src/lib/session-tool-host.ts";
import type { PlatformOfflineTextDetector } from "../src/lib/offline-ocr-provider.ts";
import type { SessionOcrBinding } from "../src/components/ScreenOcrSession.ts";
import type { OcrView } from "../src/lib/ocr-result.ts";
import { findEnglishTesseract, syntheticDigitFrame } from "./fixtures/tesseract-synthetic.ts";

const scope: CaptureScope = { sessionId: "session", surfaceId: "surface", grantId: "grant" };
const approved: OcrProfile = {
  enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
};
const region = { x: 2, y: 1, width: 4, height: 2 };
const sampleText = "retained offline text";

function channel() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    size: () => listeners.size,
  };
}

function makeCanvas() {
  const pixels = new Uint8ClampedArray(8 * 4 * 4).fill(70);
  const reads: number[][] = [];
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const canvas = {
    width: 8,
    height: 4,
    ownerDocument: doc,
    getContext: () => ({
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push([x, y, width, height]);
        return { data: pixels.slice(0, width * height * 4), width, height };
      },
    }),
  } as unknown as HTMLCanvasElement;
  return { canvas, reads, pixels };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  const listeners = new Set<() => void>();
  return {
    id: "session",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    closedReason: null,
    qualityConnection: 3,
    transportEpoch: 2,
    ...overrides,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function fixture(options: {
  host?: SessionOcrHostConfig;
  profile?: OcrProfile | undefined;
  detectedText?: string;
  holdingDetector?: boolean;
} = {}) {
  const { canvas, reads, pixels } = makeCanvas();
  const state: CaptureState = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear",
  };
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state, subscribe: () => () => {},
  });
  const grantEvents = channel();
  let hostGrant: HostCaptureGrant | undefined = { scope, capability, canvas };
  const approval = {
    getSnapshot: () => hostGrant,
    subscribe: grantEvents.subscribe,
  };
  let profile: OcrProfile | undefined = options.profile ?? approved;
  const profileEvents = channel();
  const profileSource: OcrProfileSource = { current: () => profile, subscribe: profileEvents.subscribe };
  const detections: ImageData[] = [];
  let detectorSignal: AbortSignal | undefined;
  let held: { resolve: (lines: readonly { rawValue: string }[]) => void; reject: (error: Error) => void } | undefined;
  const detector: PlatformOfflineTextDetector = {
    detect(image: ImageData, signal?: AbortSignal) {
      detections.push(image);
      detectorSignal = signal;
      if (options.holdingDetector) {
        return new Promise((resolve, reject) => { held = { resolve, reject }; });
      }
      return Promise.resolve([{ rawValue: options.detectedText ?? sampleText }]);
    },
  };
  const session = makeSession();
  const host = options.host === undefined
    ? { detector, profile: profileSource }
    : { ...options.host, profile: options.host.profile ?? profileSource };
  const provider = createSessionOcrToolProvider({ session, approval, host });
  let notifications = 0;
  const off = provider.subscribe(() => { notifications++; });
  return {
    provider, session, approval, grantEvents, profileEvents, detections, reads, pixels, canvas, capability,
    scope, get notifications() { return notifications; },
    host,
    setGrant(next: HostCaptureGrant | undefined) { hostGrant = next; grantEvents.emit(); },
    setProfile(next: OcrProfile | undefined) { profile = next; profileEvents.emit(); },
    releaseDetector(lines: readonly { rawValue: string }[] = [{ rawValue: sampleText }]) {
      held?.resolve(lines);
      held = undefined;
    },
    get detectorSignal() { return detectorSignal; },
    off,
  };
}

function bindOcr(binding: SessionOcrBinding | undefined) {
  assert.ok(binding);
  const views: OcrView[] = [];
  const ocr = bindScreenOcr(binding, (view) => views.push(view));
  ocr.setOptIn(true);
  return { binding, ocr, view: () => views.at(-1) };
}

test("no approval produces no OCR binding and no pixel reads until recognition", async () => {
  const empty = fixture();
  empty.setGrant(undefined);
  assert.equal(empty.provider.getSnapshot()?.ocr, undefined);
  assert.equal(empty.detections.length, 0);
  assert.equal(empty.reads.length, 0);
  empty.provider.dispose();
  empty.off();

  const f = fixture();
  const snapshot = f.provider.getSnapshot();
  assert.ok(snapshot);
  assert.ok(snapshot.ocr);
  assert.equal(snapshot.ocr.scope.sessionId, f.scope.sessionId);
  assert.equal(snapshot.ocr.scope.surfaceId, f.scope.surfaceId);
  assert.equal(snapshot.ocr.scope.grantId, f.scope.grantId);
  assert.ok(syntheticCaptureGrant(snapshot.ocr.capability));
  assert.equal(f.detections.length, 0);
  assert.equal(f.reads.length, 0, "approval alone must not read pixels");

  const run = bindOcr(snapshot.ocr);
  assert.equal(await run.ocr.recognize(region), "recognized");
  assert.equal(run.view()?.text, sampleText);
  assert.deepEqual(f.reads, [[2, 1, 4, 2]]);
  assert.equal(f.detections.length, 1);
  assert.ok(f.pixels.every((value) => value === 70));
  run.ocr.dispose();
  f.provider.dispose();
  f.off();
  assert.equal(f.provider.getSnapshot(), null);
});

test("capture approval withdrawal clears the binding and aborts in-flight recognition", async () => {
  const f = fixture({ holdingDetector: true });
  const snapshot = f.provider.getSnapshot();
  const run = bindOcr(snapshot!.ocr);
  const pending = run.ocr.recognize(region);
  assert.equal(f.detections.length, 1);
  assert.equal(f.detectorSignal?.aborted, false);
  f.setGrant(undefined);
  assert.equal(f.provider.getSnapshot()?.ocr, undefined);
  assert.equal(f.detectorSignal?.aborted, true);
  assert.equal(await pending, "inactive");
  assert.equal(run.view()?.text, "");
  assert.equal(syntheticCaptureGrant(run.binding.capability), undefined);
  f.releaseDetector();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(run.view()?.text, "");
  run.ocr.dispose();
  f.provider.dispose();
  f.off();
});

test("profile denial revokes the binding and a later approval rebinds", async () => {
  const f = fixture();
  const first = f.provider.getSnapshot()?.ocr;
  assert.ok(first);
  f.setProfile({ ...approved, licenseAllows: false });
  assert.equal(f.provider.getSnapshot()?.ocr, undefined);
  assert.equal(syntheticCaptureGrant(first.capability), undefined);
  f.setProfile({ ...approved, licenseAllows: true });
  const second = f.provider.getSnapshot()?.ocr;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.notEqual(second.capability, first.capability);
  f.provider.dispose();
  f.off();
});

test("disconnect clears the snapshot and releases approval and session subscriptions", async () => {
  const f = fixture();
  assert.ok(f.provider.getSnapshot()?.ocr);
  f.session.state = "reconnecting";
  f.session.emit();
  assert.equal(f.provider.getSnapshot(), null);
  f.session.state = "live";
  f.session.emit();
  assert.ok(f.provider.getSnapshot()?.ocr);
  assert.equal(f.grantEvents.size(), 1);
  assert.ok(f.session.listenerCount() >= 1);
  f.provider.dispose();
  f.provider.dispose();
  f.off();
  assert.equal(f.grantEvents.size(), 0);
  assert.equal(f.session.listenerCount(), 0);
  assert.equal(f.profileEvents.size(), 0);
});

test("missing or invalid local detector fails closed to unavailable", () => {
  for (const host of [
    {},
    { profile: undefined },
    { tesseract: { executable: "tesseract" } },
    { tesseract: { executable: "/missing/tesseract", language: "deu" as never } },
    { detector: {} as PlatformOfflineTextDetector },
  ] satisfies SessionOcrHostConfig[]) {
    const f = fixture({ host });
    assert.equal(f.provider.getSnapshot()?.ocr, undefined);
    assert.equal(f.detections.length, 0);
    f.provider.dispose();
    f.off();
  }
});

test("installed session tool host configures the local Tesseract executable and model seam", async () => {
  const invocation: { executable?: string; args?: readonly string[] } = {};
  let saved = true;
  const cleanup = installSessionToolHost({
    ocr: {
      tesseract: {
        executable: "/opt/rete/tesseract",
        modelPath: "/opt/rete/tessdata",
        language: "eng",
        run: async (request) => {
          saved = false;
          invocation.executable = request.executable;
          invocation.args = request.args;
          assert.ok(request.input instanceof Uint8Array);
          assert.ok(request.input.length > 14);
          return sampleText;
        },
      },
    },
  });
  try {
    const session = makeSession();
    const { canvas, reads } = makeCanvas();
    const state: CaptureState = {
      active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
      copyModule: "allow", copyPolicy: "allow", protection: "clear",
    };
    const capability = createSyntheticCaptureCapability({ scope, canvas, current: () => state, subscribe: () => () => {} });
    const provider = createSessionOcrToolProvider({
      session,
      approval: { getSnapshot: () => ({ scope, capability, canvas }), subscribe: () => () => {} },
    });
    const run = bindOcr(provider.getSnapshot()!.ocr);
    assert.equal(reads.length, 0);
    assert.equal(await run.ocr.recognize(region), "recognized");
    assert.equal(run.view()?.text, sampleText);
    assert.equal(saved, false);
    assert.equal(invocation.executable, "/opt/rete/tesseract");
    assert.deepEqual(invocation.args, [
      "stdin", "stdout", "--tessdata-dir", "/opt/rete/tessdata", "-l", "eng", "--psm", "6",
    ]);
    run.ocr.dispose();
    provider.dispose();
    cleanup();
    const after = createSessionOcrToolProvider({
      session,
      approval: { getSnapshot: () => ({ scope, capability, canvas }), subscribe: () => () => {} },
    });
    assert.equal(after.getSnapshot()?.ocr, undefined);
    after.dispose();
  } finally {
    cleanup();
  }
});

test("host capture approval grant is reused as the OCR capability and withdrawn with it", async () => {
  const { canvas, reads } = makeCanvas();
  const display = { index: 0 };
  const screen = {};
  const epoch = {};
  const listeners = new Set<() => void>();
  const session = makeSession({
    sid: 7,
    screen,
    captureCanvas: canvas,
    displays: [display],
    currentDisplay: 0,
    shown: [0],
    surfaceEpoch: epoch,
    privacyWanted: false,
    captureApproval: null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
  });
  const capture = createHostCaptureServices({ session });
  const detections: ImageData[] = [];
  const provider = createSessionOcrToolProvider({
    session,
    approval: capture.approval,
    host: {
      detector: {
        async detect(image) {
          detections.push(image);
          return [{ rawValue: sampleText }];
        },
      },
    },
  });
  try {
    assert.equal(provider.getSnapshot()?.ocr, undefined, "no approval before the host grant");
    session.captureApproval = Object.freeze({ display: 0, surface: 5, grant: 1, surfaceEpoch: epoch });
    session.emit();
    const hostGrant = capture.approval.getSnapshot();
    assert.ok(hostGrant);
    const surfaceCapability = capture.services.getSnapshot()?.surface?.region?.getSnapshot()?.capability;
    assert.equal(hostGrant.capability, surfaceCapability);
    const binding = provider.getSnapshot()?.ocr;
    assert.ok(binding);
    assert.ok(syntheticCaptureGrant(binding.capability));
    const run = bindOcr(binding);
    assert.equal(reads.length, 0);
    assert.equal(await run.ocr.recognize(region), "recognized");
    assert.equal(run.view()?.text, sampleText);
    assert.equal(detections.length, 1);
    assert.deepEqual(reads, [[2, 1, 4, 2]]);
    session.captureApproval = null;
    session.emit();
    assert.equal(capture.approval.getSnapshot(), undefined);
    assert.equal(provider.getSnapshot()?.ocr, undefined);
    assert.equal(syntheticCaptureGrant(binding.capability), undefined);
    run.ocr.dispose();
  } finally {
    provider.dispose();
    capture.dispose();
  }
});

const realTesseract = findEnglishTesseract();

test("product OCR adapter recognizes a real synthetic frame with local Tesseract when available", {
  skip: realTesseract ? false : "local Tesseract with eng required",
}, async () => {
  const frame = syntheticDigitFrame("12345") as unknown as {
    width: number;
    height: number;
    data: Uint8ClampedArray;
  };
  const reads: number[][] = [];
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const canvas = {
    width: frame.width,
    height: frame.height,
    ownerDocument: doc,
    getContext: () => ({
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push([x, y, width, height]);
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const source = ((y + row) * frame.width + x) * 4;
          data.set(frame.data.subarray(source, source + width * 4), row * width * 4);
        }
        return { data, width, height };
      },
    }),
  } as unknown as HTMLCanvasElement;
  const state: CaptureState = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear",
  };
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state, subscribe: () => () => {},
  });
  const session = makeSession();
  const provider = createSessionOcrToolProvider({
    session,
    approval: { getSnapshot: () => ({ scope, capability, canvas }), subscribe: () => () => {} },
    host: { tesseract: { executable: realTesseract!, language: "eng" } },
  });
  try {
    const snapshot = provider.getSnapshot();
    assert.ok(snapshot?.ocr);
    const run = bindOcr(snapshot.ocr);
    assert.equal(reads.length, 0);
    assert.equal(await run.ocr.recognize({
      x: 0, y: 0, width: frame.width, height: frame.height,
    }), "recognized");
    assert.equal((run.view()?.text ?? "").replace(/\s+/g, ""), "12345");
    assert.deepEqual(reads, [[0, 0, frame.width, frame.height]]);
    run.ocr.dispose();
  } finally {
    provider.dispose();
  }
});
