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
    const loaded = [{ ...current[0], modifierMode: mode, modifier_mode: mode }] as unknown as SavedDevice[];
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
  for (const modifierMode of ["", "future"] as unknown as ModifierMode[]) {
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

test("explicit reset removes only the selected mode and permits reselecting it", () => {
  const original = {
    ...remember([], seen, 1)[0],
    alias: "Office",
    mouse: "game" as const,
    swapCtrlCommand: false,
    autoPrivacy: true,
  };
  const [other] = remember([], { ...seen, code: "731205" }, 2);
  const neighbor = { ...other, modifierMode: "hybrid" as const };
  const f = fixture([{ ...original, modifierMode: "strict" }, neighbor]);
  const change = f.connect("strict");

  change(input, "reset-modifier");
  assert.deepEqual(f.current(), [original, neighbor]);
  assert.equal(Object.hasOwn(f.current()[0], "modifierMode"), false);

  change({ ...input, modifierMode: "strict" });
  assert.deepEqual(f.current(), [{ ...original, modifierMode: "strict" }, neighbor]);
  assert.deepEqual(f.writes, []);
});

test("explicit reset requires the same relay, code and nonempty host key", () => {
  for (const [savedHost, sessionHost] of [
    [seen, { ...seen, server: "b.example:4433" }],
    [seen, { ...seen, code: "731205" }],
    [seen, { ...seen, hostKey: "cd".repeat(32) }],
    [seen, { ...seen, hostKey: null }],
    [{ ...seen, hostKey: null }, { ...seen, hostKey: null }],
    [{ ...seen, hostKey: "" }, { ...seen, hostKey: "" }],
  ] as const) {
    const initial: SavedDevice[] = [{
      ...remember([], savedHost, 1)[0],
      modifierMode: "strict",
    }];
    const f = fixture(initial.map((device) => ({ ...device })));

    f.connect("strict")({ ...input, ...sessionHost }, "reset-modifier");
    assert.deepEqual(f.current(), initial);
    assert.deepEqual(f.writes, []);
  }
});

test("explicit reset with a disabled feature, no prior mode or a current mode never persists", () => {
  const initial: SavedDevice[] = [{
    ...remember([], seen, 1)[0],
    modifierMode: "strict",
  }];
  const f = fixture(initial.map((device) => ({ ...device })));

  f.connect("strict", false)(input, "reset-modifier");
  assert.deepEqual(f.current(), initial);
  f.connect()(input, "reset-modifier");
  assert.deepEqual(f.current(), initial);
  f.connect("strict")({ ...input, modifierMode: "swap" }, "reset-modifier");
  assert.deepEqual(f.current(), initial);
  assert.deepEqual(f.writes, []);
});

test("a stale session reset preserves another session's selection and resets its own baseline", () => {
  const [original] = remember([], seen, 1);
  const f = fixture([{ ...original, modifierMode: "strict" }]);
  const stale = f.connect("strict");
  f.connect("strict")({ ...input, modifierMode: "hybrid" });

  stale(input, "reset-modifier");
  assert.deepEqual(f.current(), [{ ...original, modifierMode: "hybrid" }]);

  stale({ ...input, modifierMode: "strict" });
  assert.deepEqual(f.current(), [{ ...original, modifierMode: "strict" }]);
  assert.deepEqual(f.writes, []);
});

test("implicit undefined preserves the saved selection", () => {
  const [original] = remember([], seen, 1);
  const selected: SavedDevice = { ...original, modifierMode: "strict" };
  const f = fixture([{ ...selected }]);

  f.connect("strict")(input);
  assert.deepEqual(f.current(), [selected]);
  assert.deepEqual(f.writes, []);
});
