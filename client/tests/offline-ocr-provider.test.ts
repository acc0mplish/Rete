import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticCaptureCapability, invalidateCaptureCapability, syntheticCaptureGrant,
  type CaptureCapability, type CaptureScope, type CaptureState } from "../src/lib/capture-access.ts";
import { createOfflineOcrProvider, type OfflineOcrApproval, type PlatformOfflineTextDetector } from "../src/lib/offline-ocr-provider.ts";
import type { OcrAudit } from "../src/lib/ocr-policy.ts";
import type { OcrProfile, OcrProfileSource } from "../src/lib/ocr-profile.ts";
import type { OcrView } from "../src/lib/ocr-result.ts";
import { bindScreenOcr } from "../src/lib/screen-ocr.ts";

const approved: OcrProfile = {
  enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
};
const sampleText = "offline sample text";
const region = { x: 2, y: 1, width: 4, height: 2 };
const scope = { sessionId: "session", surfaceId: "surface", grantId: "grant" };

function channel() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() { for (const listener of [...listeners]) listener(); },
    size: () => listeners.size,
  };
}

function fixture(options: {
  detector?: PlatformOfflineTextDetector | null;
  profile?: OcrProfile | undefined;
  state?: Partial<CaptureState>;
  snapshot?: boolean;
  approvalScope?: CaptureScope;
  approvalCapability?: CaptureCapability;
} = {}) {
  const pixels = new Uint8ClampedArray(8 * 4 * 4).fill(70);
  const reads: number[][] = [];
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const canvas = {
    width: 8, height: 4, ownerDocument: doc,
    getContext: () => ({
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push([x, y, width, height]);
        return { data: pixels.slice(0, width * height * 4), width, height };
      },
    }),
  } as unknown as HTMLCanvasElement;
  let profile: OcrProfile | undefined = options.profile ?? approved;
  const profileEvents = channel();
  const profileSource: OcrProfileSource = { current: () => profile, subscribe: profileEvents.subscribe };
  let state: CaptureState = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear", ...options.state,
  };
  const captureEvents = channel();
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state, subscribe: captureEvents.subscribe,
  });
  const audit: OcrAudit[] = [];
  const writes: string[] = [];
  const clipboard = { async prepare() { return (text: string) => { writes.push(text); return undefined; }; } };
  const app = (overrides: Partial<OfflineOcrApproval> = {}): OfflineOcrApproval => ({
    scope: options.approvalScope ?? scope, capability: options.approvalCapability ?? capability,
    profile: profileSource, clipboard, audit: (event) => { audit.push(event); }, ...overrides,
  });
  const detections: ImageData[] = [];
  let holding = false;
  let held: { resolve: (lines: readonly { rawValue: string }[]) => void } | undefined;
  const injected: PlatformOfflineTextDetector | undefined = options.detector === null ? undefined : options.detector ?? {
    detect(image: ImageData) {
      detections.push(image);
      if (!holding) return Promise.resolve([{ rawValue: sampleText }]);
      return new Promise<readonly { rawValue: string }[]>((resolve) => { held = { resolve }; });
    },
  };
  let snapshot: OfflineOcrApproval | undefined = options.snapshot === false ? undefined : app();
  const sourceEvents = channel();
  const provider = createOfflineOcrProvider(
    { getSnapshot: () => snapshot, subscribe: sourceEvents.subscribe }, injected);
  function bindOcr() {
    const binding = provider.getBinding();
    assert.ok(binding, "expected a live OCR binding");
    const views: OcrView[] = [];
    const ocr = bindScreenOcr(binding, (view) => views.push(view));
    ocr.setOptIn(true);
    return { binding, ocr, view: () => views.at(-1) };
  }
  return {
    provider, capability, scope, pixels, reads, detections, audit, writes, bindOcr,
    getBinding: () => provider.getBinding(),
    makeApproval: app,
    setApproval(next: OfflineOcrApproval | undefined) { snapshot = next; sourceEvents.emit(); },
    setProfile(next: OcrProfile | undefined) { profile = next; profileEvents.emit(); },
    holdDetector() { holding = true; held = undefined; },
    releaseDetector(lines = [{ rawValue: sampleText }]) {
      holding = false;
      held?.resolve(lines);
      held = undefined;
    },
    sourceEvents, profileEvents,
  };
}

test("produces a binding only for approved live capture scope and an injected offline detector", async () => {
  const f = fixture();
  try {
    const run = f.bindOcr();
    assert.deepEqual(run.binding.scope, f.scope);
    assert.ok(syntheticCaptureGrant(run.binding.capability));
    assert.equal(await run.ocr.recognize(region), "recognized");
    assert.equal(run.view()?.text, sampleText);
    assert.deepEqual(f.reads, [[2, 1, 4, 2]]);
    assert.equal(f.detections.length, 1);
    assert.equal(f.detections[0]!.width, 4);
    assert.equal(f.detections[0]!.height, 2);
    assert.equal(await run.ocr.copy(), "copied");
    assert.deepEqual(f.writes, [sampleText]);
    assert.deepEqual(f.audit.map(({ action, outcome }) => [action, outcome]),
      [["recognize", "recognized"], ["copy", "copied"]]);
    run.ocr.dispose();
  } finally { f.provider.dispose(); }

  for (const [label, options] of [
    ["missing detector", { detector: null }],
    ["malformed detector", { detector: {} as PlatformOfflineTextDetector }],
    ["inactive capture", { state: { active: false } }],
    ["mismatched scope", { approvalScope: { ...scope, grantId: "other" } }],
    ["blocked profile", { profile: { ...approved, licenseAllows: false } }],
  ] as const) {
    const g = fixture(options);
    assert.equal(g.getBinding(), undefined, label);
    assert.equal(g.detections.length, 0, label);
    assert.equal(g.profileEvents.size(), 1, label);
    if (label === "blocked profile") {
      g.setProfile({ ...approved, licenseAllows: true });
      assert.ok(g.getBinding(), label);
    }
    g.provider.dispose();
    assert.equal(g.profileEvents.size(), 0, label);
    assert.equal(g.sourceEvents.size(), 0, label);
  }
  const late = fixture({ snapshot: false });
  assert.equal(late.getBinding(), undefined);
  late.setApproval(late.makeApproval());
  assert.ok(late.getBinding());
  late.provider.dispose();
});

test("real screen-ocr cancel aborts the offline detector job and ignores a late result", async () => {
  const f = fixture();
  try {
    const run = f.bindOcr();
    f.holdDetector();
    const pending = run.ocr.recognize(region);
    assert.equal(f.detections.length, 1);
    const image = f.detections[0]!;
    run.ocr.cancel();
    assert.equal(await pending, "cancelled");
    assert.equal(run.view()?.text, "");
    assert.equal(run.view()?.status, "cancelled");
    assert.ok(image.data.every((value) => value === 0));
    f.releaseDetector([{ rawValue: sampleText }]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(run.view()?.text, "");
    assert.equal(await run.ocr.recognize(region), "recognized");
    assert.equal(run.view()?.text, sampleText);
    assert.deepEqual(f.reads, [[2, 1, 4, 2], [2, 1, 4, 2]]);
    assert.ok(f.pixels.every((value) => value === 70));
    run.ocr.dispose();
  } finally { f.provider.dispose(); }
});

test("blocked profile revokes the binding, aborts pending OCR and rejects stale results", async () => {
  const f = fixture();
  try {
    const first = f.bindOcr();
    f.holdDetector();
    const pending = first.ocr.recognize(region);
    assert.equal(f.detections.length, 1);
    f.setProfile({ ...approved, licenseAllows: false });
    assert.equal(f.getBinding(), undefined);
    assert.equal(syntheticCaptureGrant(first.binding.capability), undefined);
    assert.equal(await pending, "inactive");
    assert.equal(first.view()?.text, "");
    f.releaseDetector([{ rawValue: sampleText }]);
    await Promise.resolve();
    await assert.rejects(
      first.binding.recognizer.recognize(f.detections[0]!, new AbortController().signal),
      { name: "AbortError" },
    );
    assert.equal(f.detections.length, 1);
    assert.equal(f.profileEvents.size(), 1);
    f.setProfile({ ...approved, licenseAllows: true });
    const second = f.getBinding();
    assert.ok(second);
    assert.notEqual(second, first.binding);
    assert.notEqual(second.capability, first.binding.capability);
    assert.ok(syntheticCaptureGrant(second.capability));
    assert.equal(await first.ocr.recognize(region), "inactive");
    assert.equal(f.detections.length, 1);
    const next = f.bindOcr();
    assert.equal(await next.ocr.recognize(region), "recognized");
    assert.equal(next.view()?.text, sampleText);
    assert.equal(f.detections.length, 2);
    next.ocr.dispose();
    first.ocr.dispose();
  } finally { f.provider.dispose(); }
  assert.equal(f.profileEvents.size(), 0);
  assert.equal(f.sourceEvents.size(), 0);
});

test("capture invalidation and provider disposal abort pending OCR and release listeners", async () => {
  const inv = fixture();
  const invRun = inv.bindOcr();
  inv.holdDetector();
  const invPending = invRun.ocr.recognize(region);
  assert.equal(inv.detections.length, 1);
  invalidateCaptureCapability(inv.capability);
  assert.equal(inv.getBinding(), undefined);
  assert.equal(await invPending, "inactive");
  assert.equal(invRun.view()?.text, "");
  inv.releaseDetector([{ rawValue: sampleText }]);
  await Promise.resolve();
  assert.equal(inv.profileEvents.size(), 1);
  inv.setApproval(undefined);
  assert.equal(inv.profileEvents.size(), 0);
  invRun.ocr.dispose();
  inv.provider.dispose();
  assert.equal(inv.sourceEvents.size(), 0);
  await assert.rejects(
    invRun.binding.recognizer.recognize(inv.detections[0]!, new AbortController().signal),
    { name: "AbortError" },
  );
  assert.equal(inv.detections.length, 1);

  const disp = fixture();
  const dispRun = disp.bindOcr();
  disp.holdDetector();
  const dispPending = dispRun.ocr.recognize(region);
  let notifications = 0;
  disp.provider.subscribe(() => { notifications++; });
  disp.provider.dispose();
  assert.equal(disp.getBinding(), undefined);
  assert.equal(notifications, 1);
  assert.equal(await dispPending, "inactive");
  assert.equal(dispRun.view()?.text, "");
  assert.equal(disp.profileEvents.size(), 0);
  assert.equal(disp.sourceEvents.size(), 0);
  disp.setProfile({ ...approved, licenseAllows: false });
  disp.setApproval(disp.makeApproval());
  assert.equal(disp.getBinding(), undefined);
  disp.provider.dispose();
  dispRun.ocr.dispose();
  await assert.rejects(
    dispRun.binding.recognizer.recognize(disp.detections[0]!, new AbortController().signal),
    { name: "AbortError" },
  );
  disp.releaseDetector([{ rawValue: sampleText }]);
  await Promise.resolve();
});

test("replacing and replaying an approval rejects the previous binding's stale results", async () => {
  const f = fixture();
  try {
    const first = f.bindOcr();
    f.holdDetector();
    const pending = first.ocr.recognize(region);
    const firstImage = f.detections[0]!;
    assert.equal(f.detections.length, 1);
    f.setApproval(undefined);
    assert.equal(f.getBinding(), undefined);
    assert.equal(f.profileEvents.size(), 0);
    assert.equal(await pending, "inactive");
    f.releaseDetector([{ rawValue: sampleText }]);
    f.setApproval(f.makeApproval());
    assert.equal(f.profileEvents.size(), 1);
    const second = f.getBinding();
    assert.ok(second);
    assert.notEqual(second, first.binding);
    assert.notEqual(second.capability, first.binding.capability);
    f.sourceEvents.emit();
    assert.equal(f.getBinding(), second);
    await assert.rejects(
      first.binding.recognizer.recognize(firstImage, new AbortController().signal),
      { name: "AbortError" },
    );
    assert.equal(f.detections.length, 1);
    const run = f.bindOcr();
    assert.equal(await run.ocr.recognize(region), "recognized");
    assert.equal(run.view()?.text, sampleText);
    assert.equal(f.detections.length, 2);
    assert.deepEqual(f.audit.map(({ outcome }) => outcome), ["inactive", "recognized"]);
    run.ocr.dispose();
    first.ocr.dispose();
  } finally { f.provider.dispose(); }
});

test("trusted detector receives an abort signal that fires on in-flight approval withdrawal", async () => {
  let resolveLines!: (lines: readonly { rawValue: string }[]) => void;
  const signals: (AbortSignal | undefined)[] = [];
  const f = fixture({
    detector: {
      detect(_image: ImageData, signal?: AbortSignal) {
        signals.push(signal);
        return new Promise<readonly { rawValue: string }[]>((resolve) => { resolveLines = resolve; });
      },
    },
  });
  try {
    const run = f.bindOcr();
    const pending = run.ocr.recognize(region);
    assert.equal(signals.length, 1);
    assert.ok(signals[0] instanceof AbortSignal);
    assert.equal(signals[0]!.aborted, false);
    f.setApproval(undefined);
    assert.equal(signals[0]!.aborted, true);
    assert.equal(await pending, "inactive");
    assert.equal(run.view()?.text, "");
    resolveLines([{ rawValue: sampleText }]);
    await Promise.resolve();
    assert.equal(run.view()?.text, "");
    run.ocr.dispose();
  } finally { f.provider.dispose(); }
});
