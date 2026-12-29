import assert from "node:assert/strict";
import test from "node:test";
import type { QualitySettings, SavedDevice } from "../src/lib/api.ts";
import { dispatchSavedDevice, matchingDesktop, savedDeviceBlock, savedDeviceModes, viewOnlyPending, type SavedDeviceDispatch } from "../src/lib/saved-device-actions.ts";
import type { RelayState, Session } from "../src/lib/store.ts";

const quality: QualitySettings = { fps: 30, bitrateKbps: 2000, maxShort: 1080, adaptive: true, codec: "h264" };

function fixture() {
  const relay: RelayState = {
    server: "relay.test", fingerprint: "", name: "Test relay",
    link: {} as NonNullable<RelayState["link"]>, status: { state: "connected" }, problem: null,
  };
  const device: SavedDevice = {
    server: relay.server, code: "123456", name: "Test workstation", os: "Windows 11",
    alias: null, resume: null, hostKey: null, lastUsed: 0, quality,
  };
  const state: ReturnType<SavedDeviceDispatch["get"]> = {
    view: "home", confirm: null, selectedServer: relay.server, savingServers: false,
    servers: [relay], devices: [device], sessions: [], decoders: ["h264"],
    draft: {
      code: "654321", pairing: "098765", mode: "desktop", preset: "balanced",
      resolution: { local: true, width: "", height: "", position: "left", landscape: false },
      error: null, busy: false, resolutionError: false,
    },
  };
  const calls: unknown[][] = [];
  const deps: SavedDeviceDispatch = {
    get: () => state,
    supports: () => true,
    quality: (_state, current) => current.quality,
    atCapacity: () => false,
    readScreen: async () => ({ width: 1920, height: 1080 }),
    openSession: async (...args) => { calls.push(args); },
    openTerminal: async (code, options, check) => { if (check()) calls.push([code, options]); },
    focus: (id) => { calls.push(["focus", id]); },
  };
  return { deps, state, target: { device, relay }, calls };
}

test("all five modes use the exact saved target and requested mode", async () => {
  const { deps, target, calls } = fixture();
  const options = { server: target.relay.server, pairing: null };
  const code = target.device.code;
  for (const mode of savedDeviceModes) assert.equal(await dispatchSavedDevice(deps, target, mode), undefined);
  assert.deepEqual(calls, [
    [code, quality, { ...options, mode: "desktop" }],
    [code, quality, { ...options, mode: "viewOnly" }],
    [code, quality, { ...options, mode: "extension", extension: { width: 1080, height: 1920, follow: false, position: "left" } }],
    [code, quality, { ...options, mode: "application" }],
    [code, options],
  ]);
});

test("active tabs must match both relay and mode", async () => {
  const { deps, state, target, calls } = fixture();
  const tab = (id: string, mode: string, server = target.relay.server) =>
    ({ id, mode, server, code: target.device.code, kind: "desktop", state: "live", hostPlatform: "windows" }) as Session;
  state.sessions = [tab("wrong-relay", "viewOnly", "other.test"), tab("desktop", "desktop"), tab("app", "application")];
  await dispatchSavedDevice(deps, target, "viewOnly");
  state.sessions.push(tab("view-only", "viewOnly"));
  await dispatchSavedDevice(deps, target, "viewOnly");
  await dispatchSavedDevice(deps, target, "application");
  await dispatchSavedDevice(deps, target, "desktop");
  const options = { server: target.relay.server, pairing: null };
  assert.deepEqual(calls, [
    [target.device.code, quality, { ...options, mode: "viewOnly" }],
    ["focus", "view-only"],
    [target.device.code, quality, { ...options, mode: "application" }],
    ["focus", "desktop"],
  ]);
});

test("direct and saved viewing wait for pending control without opening a duplicate", async () => {
  const { deps, state, target, calls } = fixture();
  const tab = {
    id: "watch", kind: "desktop", server: target.device.server, code: target.device.code,
    state: "live", mode: "viewOnly", viewOnlyLocked: false, viewOnlyPending: false,
  };
  const closed = { ...tab, id: "old", mode: "desktop", state: "closed" } as Session;
  state.sessions = [closed, tab as Session];
  const view = () => dispatchSavedDevice(deps, target, "viewOnly");
  const direct = () => viewOnlyPending(state.sessions, { server: target.relay.server, code: tab.code }, "viewOnly");
  assert.deepEqual([direct(), savedDeviceBlock(deps, target, "viewOnly")], [false, undefined]);
  const delayed = Promise.resolve().then(view);
  tab.viewOnlyPending = true;
  assert.deepEqual([direct(), savedDeviceBlock(deps, target, "viewOnly")], [true, "modePending"]);
  assert.equal(await delayed, "modePending");
  assert.deepEqual(calls, []);

  tab.viewOnlyPending = false;
  tab.viewOnlyLocked = true;
  assert.deepEqual([direct(), await view()], [false, undefined]);
  tab.viewOnlyLocked = false;
  assert.equal(await view(), undefined);
  tab.viewOnlyPending = true;
  assert.equal(await view(), "modePending");
  tab.mode = "desktop";
  tab.viewOnlyPending = false;
  deps.atCapacity = () => assert.fail("focusing the granted tab must bypass capacity checks");
  assert.equal(matchingDesktop(state.sessions, target.device, "desktop"), tab);
  assert.equal(savedDeviceBlock(deps, target, "desktop"), undefined);
  assert.deepEqual([direct(), await dispatchSavedDevice(deps, target, "desktop")], [false, undefined]);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ["focus", tab.id]));
  deps.atCapacity = () => false;
  deps.quality = () => null;
  assert.equal(await view(), "quality");
  assert.equal(calls.length, 3);
});

test("a closed-only desktop match reuses its slot at capacity", async () => {
  const { deps, state, target, calls } = fixture();
  const { server, code } = target.device;
  const closed = { id: "old", kind: "desktop", server, code, mode: "desktop", state: "closed" } as Session;
  state.sessions = [closed];
  deps.atCapacity = (_, replacing) => !replacing;
  assert.equal(matchingDesktop(state.sessions, target.device, "desktop"), closed);
  assert.equal(await dispatchSavedDevice(deps, target, "desktop"), undefined);
  assert.deepEqual(calls, [[code, quality, { server, pairing: null, mode: "desktop" }]]);
});

test("same-target pairing follows direct validation", async () => {
  const { deps, state, target, calls } = fixture();
  state.draft = { ...state.draft, code: target.device.code, pairing: "", error: { kind: "pairingRequired" } };
  assert.equal(await dispatchSavedDevice(deps, target, "application"), "pairing");
  state.draft.pairing = "001234";
  await dispatchSavedDevice(deps, target, "application");
  assert.deepEqual(calls, [[target.device.code, quality, {
    server: target.relay.server, mode: "application", pairing: "001234",
  }]]);
});

test("unavailable actions report reasons without dispatch", async () => {
  const { deps, state, target, calls } = fixture();
  state.draft.busy = true;
  assert.equal(await dispatchSavedDevice(deps, target, "desktop"), "busy");
  state.draft.busy = false;
  deps.atCapacity = () => true;
  assert.equal(await dispatchSavedDevice(deps, target, "desktop"), "capacity");
  deps.atCapacity = () => false;
  deps.supports = (mode) => mode !== "application";
  assert.equal(await dispatchSavedDevice(deps, target, "application"), "unsupported");
  deps.quality = () => null;
  assert.equal(await dispatchSavedDevice(deps, target, "viewOnly"), "quality");
  deps.quality = () => quality;
  deps.readScreen = async () => ({ width: 0, height: 0 });
  assert.equal(await dispatchSavedDevice(deps, target, "extension"), "resolution");
  state.servers = [{ ...target.relay, status: { state: "connecting" } }];
  assert.equal(await dispatchSavedDevice(deps, target, "terminal"), "relay");
  const mobile = { ...target.device, os: "iOS" };
  state.servers = [target.relay];
  state.devices = [mobile];
  assert.equal(await dispatchSavedDevice(deps, { ...target, device: mobile }, "terminal"), "unsupported");
  assert.equal(await dispatchSavedDevice(deps, { ...target, device: mobile }, "desktop"), "unsupported");
  assert.deepEqual(calls, []);
});

test("relay and device changes invalidate captured actions before and during preparation", async () => {
  for (const change of ["relay", "link", "device", "draft", "pairing", "resolution", "permission"] as const) {
    const { deps, state, target, calls } = fixture();
    const mutate = () => {
      if (change === "relay") state.selectedServer = "other.test";
      if (change === "link") state.servers = [{ ...target.relay, link: {} as NonNullable<RelayState["link"]> }];
      if (change === "device") state.devices = [{ ...target.device, name: "Replacement" }];
      if (change === "draft") state.draft = { ...state.draft, code: "789123" };
      if (change === "pairing") state.draft.pairing = "000123";
      if (change === "resolution") state.draft.resolution.position = "above";
      if (change === "permission") deps.supports = (mode) => mode !== "extension";
    };
    deps.readScreen = async () => {
      mutate();
      return { width: 1920, height: 1080 };
    };
    assert.equal(await dispatchSavedDevice(deps, target, "extension"),
      change === "permission" ? "unsupported" : "stale", change);
    if (change === "relay" || change === "link" || change === "device") {
      assert.equal(savedDeviceBlock(deps, target, "terminal"), "stale", change);
    }
    assert.deepEqual(calls, []);
  }
});

test("terminal rechecks the target after its module loads", async () => {
  for (const change of [null, "device", "relay", "draft", "permission", "capacity", "action"] as const) {
    const { deps, state, target, calls } = fixture();
    let current = true;
    const openTerminal = deps.openTerminal;
    deps.openTerminal = async (code, options, check) => {
      state.draft = { ...state.draft, code, pairing: options.pairing ?? "", mode: "terminal", busy: true, error: null };
      await Promise.resolve();
      if (change === "device") state.devices = [];
      if (change === "relay") state.selectedServer = "other.test";
      if (change === "draft") state.draft = { ...state.draft, pairing: "001234" };
      if (change === "permission") deps.supports = () => false;
      if (change === "capacity") deps.atCapacity = () => true;
      if (change === "action") current = false;
      await openTerminal(code, options, check);
    };
    const expected = change === "permission" ? "unsupported" : change === "capacity" ? "capacity"
      : change ? "stale" : undefined;
    assert.equal(await dispatchSavedDevice(deps, target, "terminal", () => current), expected, String(change));
    assert.deepEqual(calls, change ? [] : [[target.device.code, { server: target.relay.server, pairing: null }]]);
  }
});

test("a newer saved action supersedes an extension still reading the local screen", async () => {
  const { deps, target, calls } = fixture();
  let current = true;
  const pending = dispatchSavedDevice(deps, target, "extension", () => current);
  current = false;
  await dispatchSavedDevice(deps, target, "application");
  assert.equal(await pending, "stale");
  assert.deepEqual(calls, [[target.device.code, quality, {
    server: target.relay.server, pairing: null, mode: "application",
  }]]);
});
