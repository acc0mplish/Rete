import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureDenial, createSyntheticCaptureCapability, invalidateCaptureCapability,
  type CaptureState,
} from "../src/lib/capture-access.ts";
import {
  allowsRegionCapture, createRegionCaptureSetting, REGION_CAPTURE_SETTING_KEY,
  regionCaptureBuildAllowed, regionCaptureGuard, regionCapturePageState, regionCaptureSettingEnabled,
  watchRegionCapture, watchRegionCapturePage, type RegionCapturePageState, type RegionCaptureProfile,
} from "../src/lib/region-capture-profile.ts";

const scope = { sessionId: "session", surfaceId: "surface", grantId: "grant" };
const canvas = { width: 640, height: 360 } as HTMLCanvasElement;
const approved: CaptureState = {
  scope, canvas, active: true, captureConsent: "allow", captureModule: "allow",
  copyModule: "allow", copyPolicy: "allow", protection: "clear",
};

function gated(patch: Partial<CaptureState> = {}) {
  let state: CaptureState = { ...approved, ...patch };
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state,
    subscribe() { return () => {}; },
  });
  const profile = (extra: Partial<RegionCaptureProfile> = {}): RegionCaptureProfile => ({
    includedInBuild: true, profile: "full", enabled: true,
    scope, capability, ...extra,
  });
  return { capability, profile, setState(next: CaptureState) { state = next; } };
}

test("build flag, eligible profile and explicit setting default closed", () => {
  assert.equal(regionCaptureBuildAllowed("1", "full"), true);
  assert.equal(regionCaptureBuildAllowed("1", "controller"), true);
  for (const [flag, profile] of [["0", "full"], ["1", "agent"], ["1", "web-console"], [true, "full"]] as const) {
    assert.equal(regionCaptureBuildAllowed(flag, profile), false, `${String(flag)}:${profile}`);
  }
  assert.equal(regionCaptureSettingEnabled("1"), true);
  for (const value of ["0", undefined, true, 1]) assert.equal(regionCaptureSettingEnabled(value), false);
  const base = { includedInBuild: true, profile: "full", enabled: true };
  assert.equal(allowsRegionCapture(base), true);
  assert.equal(regionCaptureGuard({ ...base, includedInBuild: false }), "disabled");
  assert.equal(regionCaptureGuard({ ...base, profile: "agent" }), "disabled");
  assert.equal(regionCaptureGuard({ ...base, enabled: false }), "setting");
});

test("visibility, pagehide, user setting, policy revocation and surface replacement guard capture", () => {
  const f = gated();
  assert.equal(regionCaptureGuard(f.profile()), null);
  assert.equal(regionCaptureGuard(f.profile({ hidden: true })), "hidden");
  assert.equal(regionCaptureGuard(f.profile({ pageHidden: true })), "pagehide");
  assert.equal(regionCaptureGuard(f.profile({ enabled: false })), "setting");
  for (const [patch, reason] of [
    [{ captureConsent: "deny" }, "consent"],
    [{ captureModule: "deny" }, "module"],
    [{ copyPolicy: "deny" }, "policy"],
    [{ protection: "unknown" }, "protection"],
  ] as const) {
    const denied = gated(patch as Partial<CaptureState>);
    assert.equal(regionCaptureGuard(denied.profile()), reason, reason);
  }
  assert.equal(regionCaptureGuard(f.profile({
    scope: { ...scope, surfaceId: "replaced" },
  })), "inactive");
  assert.equal(regionCaptureGuard(f.profile({ capability: null })), "inactive");
  const moved = gated();
  moved.setState({ ...approved, canvas: { width: 800, height: 600 } as HTMLCanvasElement });
  assert.equal(regionCaptureGuard(moved.profile()), "inactive");
  assert.equal(captureDenial(scope, canvas, approved), undefined);
});

test("unavailable grant state denies capture during render", () => {
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current() { throw new Error("unavailable"); },
    subscribe() { return () => {}; },
  });
  assert.equal(regionCaptureGuard(gated().profile({ capability })), "inactive");
});

test("page watcher publishes visibility, pagehide and pageshow then unsubscribes", () => {
  const view = new EventTarget();
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: view }) as
    Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> & { defaultView: EventTarget };
  const states: RegionCapturePageState[] = [];
  const off = watchRegionCapturePage(doc, (state) => states.push(state));
  (doc as unknown as { hidden: boolean }).hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  view.dispatchEvent(new Event("pagehide"));
  view.dispatchEvent(new Event("pageshow"));
  (doc as unknown as { hidden: boolean }).hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  off();
  off();
  view.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(states, [
    { hidden: false, pageHidden: false },
    { hidden: true, pageHidden: false },
    { hidden: true, pageHidden: true },
    { hidden: true, pageHidden: false },
    { hidden: false, pageHidden: false },
  ]);
  assert.deepEqual(regionCapturePageState({ hidden: true }, true), { hidden: true, pageHidden: true });
});

test("capability watcher stops after invalidation and disposal", () => {
  const listeners = new Set<() => void>();
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => approved,
    subscribe(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  });
  let calls = 0;
  const off = watchRegionCapture(capability, () => { calls++; });
  assert.equal(listeners.size, 1);
  invalidateCaptureCapability(capability);
  assert.equal(calls, 1);
  off();
  off();
  assert.equal(listeners.size, 0);
  invalidateCaptureCapability(capability);
  assert.equal(calls, 1);
});

test("local setting is opt-in, updates listeners and follows storage events", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
  };
  const setting = createRegionCaptureSetting(storage);
  let changes = 0;
  const off = setting.subscribe(() => { changes++; });
  assert.equal(setting.get(), false);
  assert.equal(setting.set(true), true);
  assert.equal(setting.get(), true);
  assert.deepEqual([...values], [[REGION_CAPTURE_SETTING_KEY, "1"]]);
  assert.equal(setting.refresh({ key: "other", newValue: "0" }), false);
  storage.setItem(REGION_CAPTURE_SETTING_KEY, "0");
  assert.equal(setting.refresh({ key: REGION_CAPTURE_SETTING_KEY, newValue: "0" }), true);
  assert.equal(setting.get(), false);
  storage.setItem(REGION_CAPTURE_SETTING_KEY, "1");
  assert.equal(setting.refresh({ key: REGION_CAPTURE_SETTING_KEY, newValue: "1" }), true);
  assert.equal(changes, 3);
  off();
  assert.equal(setting.set(false), true);
  assert.equal(setting.refresh({ key: REGION_CAPTURE_SETTING_KEY, newValue: "1" }), false);
  assert.equal(setting.get(), false);
  assert.equal(changes, 3);
  assert.equal(createRegionCaptureSetting(null).set(true), false);
});

test("live reads before delivery cannot consume the storage transition", () => {
  let stored: string | null = "1";
  const setting = createRegionCaptureSetting({ getItem: () => stored, setItem: () => assert.fail() });
  const observed: boolean[] = [];
  setting.subscribe(() => observed.push(setting.get(), setting.get()));
  assert.equal(setting.get(), true);
  stored = "0";
  assert.equal(setting.get(), false);
  assert.deepEqual(observed, []);
  setting.refresh({ key: REGION_CAPTURE_SETTING_KEY, newValue: "0" });
  stored = "1";
  assert.equal(setting.get(), true);
  setting.refresh({ key: REGION_CAPTURE_SETTING_KEY, newValue: "1" });
  stored = null;
  assert.equal(setting.get(), false);
  setting.refresh({ key: null, newValue: null });
  assert.deepEqual(observed, [false, false, true, true, false, false]);
});

test("queued storage revocations are observed even after another tab restored opt-in", () => {
  const key = REGION_CAPTURE_SETTING_KEY;
  let stored = "1";
  const setting = createRegionCaptureSetting({ getItem: () => stored, setItem: () => assert.fail() });
  assert.equal(setting.get(), true);
  const observed: boolean[] = [];
  setting.subscribe(() => observed.push(setting.get()));
  for (const event of [{ key, newValue: "0" }, { key, newValue: null }, { key: null, newValue: null }]) {
    setting.refresh(event);
    setting.refresh({ key, newValue: "1" });
  }
  assert.deepEqual(observed, [false, true, false, true, false, true]);
  stored = "0";
  setting.refresh({ key, newValue: "1" });
  assert.equal(setting.get(), false);
});
