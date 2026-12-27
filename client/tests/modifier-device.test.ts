import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModifierMode, SavedDevice } from "../src/lib/api.ts";
import {
  forgetDevice,
  inputSettingsHandler,
  mergeLoadedDevices,
  remember,
  renameDevice,
  storageDevices,
} from "../src/lib/devices.ts";

const seen = {
  server: "a.example:4433",
  code: "482913",
  name: "Desktop",
  os: "macOS",
  resume: null,
  quality: null,
  hostKey: "ab".repeat(32),
};
const input = { ...seen, mouseMode: "desktop" as const, swapCtrlCommand: true };

function fixture(initial = remember([], seen, 1)) {
  let list = initial;
  const writes: SavedDevice[][] = [];
  const connect = (modifierMode?: ModifierMode, enabled = true) => inputSettingsHandler(
    { ...input, modifierMode }, enabled, () => list,
    (next) => { list = next; },
    (next) => {
      list = next;
      writes.push(storageDevices(next));
    },
  );
  return { connect, writes, current: () => list };
}

test("mode alone never saves or copies unrelated session settings", () => {
  const f = fixture();
  const change = f.connect();
  const [original] = f.current();
  for (const modifierMode of ["strict", "hybrid", "swap"] as const) {
    change({ ...input, modifierMode });
    assert.deepEqual(f.current(), [{ ...original, modifierMode }]);
  }
  assert.equal(f.writes.length, 0);

  change({ ...input, modifierMode: "swap", mouseMode: "game" });
  change({ ...input, modifierMode: "swap", mouseMode: "game", swapCtrlCommand: false });
  assert.deepEqual(f.writes, [
    [{ ...original, mouse: "game", swapCtrlCommand: true }],
    [{ ...original, mouse: "game", swapCtrlCommand: false }],
  ]);
  assert.equal(f.current()[0].modifierMode, "swap");
});

test("explicit selection survives refresh, terminal save and rename only in memory", () => {
  const f = fixture();
  f.connect()({ ...input, modifierMode: "strict" });
  let list = remember(f.current(), { ...seen, mouse: "desktop", swapCtrlCommand: false }, 2);
  list = remember(list, seen, 3);
  list = renameDevice(list, seen, "Office");
  const stored = storageDevices(list);
  assert.equal(list[0].modifierMode, "strict");
  assert.equal("modifierMode" in stored[0], false);
  const loaded = mergeLoadedDevices([], stored);
  assert.equal(loaded[0].modifierMode, undefined);
  assert.equal(loaded[0].alias, "Office");
  assert.equal(loaded[0].swapCtrlCommand, false);
  assert.deepEqual(forgetDevice(list, seen), []);
});

test("loaded modes are discarded for new and matching devices, including native spelling", () => {
  const current = remember([], seen, 2);
  for (const mode of ["swap", "strict", "hybrid", "future", "", null]) {
    const loaded = [{ ...current[0], modifierMode: mode, modifier_mode: mode }] as SavedDevice[];
    assert.deepEqual(mergeLoadedDevices([], loaded), current);
    assert.deepEqual(mergeLoadedDevices(current, loaded), current);
    const selected = [{ ...current[0], modifierMode: "strict" as const }];
    assert.deepEqual(mergeLoadedDevices(selected, loaded), selected);
    assert.deepEqual(storageDevices([...selected, ...loaded]), [...current, ...current]);
  }
});

test("independent session baselines preserve current mode on legacy and OFF writes", () => {
  const f = fixture();
  const stale = f.connect("strict");
  f.connect()({ ...input, modifierMode: "hybrid" });
  stale({ ...input, modifierMode: "strict" });
  f.connect(undefined, false)({ ...input, modifierMode: "swap", swapCtrlCommand: false });
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[0][0].swapCtrlCommand, true);
  assert.equal(f.writes[1][0].swapCtrlCommand, false);
  assert.equal(f.current()[0].modifierMode, "hybrid");
  for (const modifierMode of ["", "future"] as ModifierMode[]) {
    f.connect("hybrid")({ ...input, modifierMode });
    assert.equal(f.current()[0].modifierMode, "hybrid");
  }
  assert.equal(f.writes.length, 2);
});

test("selection is isolated by relay, code and confirmed host identity", () => {
  for (const host of [
    { ...seen, server: "b.example:4433" },
    { ...seen, code: "731205" },
    { ...seen, hostKey: "cd".repeat(32) },
  ]) {
    const f = fixture();
    f.connect()({ ...input, modifierMode: "swap" });
    const next = fixture(remember(f.current(), host, 3));
    assert.equal(next.current()[0].modifierMode, undefined);
    next.connect()({ ...input, modifierMode: "strict" });
    assert.equal(next.current()[0].modifierMode, undefined);
    assert.equal(next.writes.length, 0);
  }
});
