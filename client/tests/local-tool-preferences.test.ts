import assert from "node:assert/strict";
import test from "node:test";
import { createLocalToolPreferences } from "../src/lib/local-tool-preferences.ts";

const homeKey = "rete.ui.home.v1";
const keysKey = "rete.ui.keys.v1";
const paletteKey = "rete.ui.palette.v1";

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const failures = { read: false, write: false };
  const storage = {
    getItem(key: string) {
      if (failures.read) throw new Error("read blocked");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (failures.write) throw new Error("write blocked");
      values.set(key, value);
    },
  };
  return { storage, values, failures };
}

test("missing preferences and unavailable storage default all tools to enabled", () => {
  const { storage, values } = fakeStorage();
  for (const source of [storage, null]) {
    const preferences = createLocalToolPreferences(source);
    assert.equal(preferences.get("ui.home"), true);
    assert.equal(preferences.get("ui.keys"), true);
    assert.equal(preferences.get("ui.palette"), true);
  }
  assert.equal(values.size, 0);
});

test("each tool persists its own exact key and boolean encoding", () => {
  const { storage, values } = fakeStorage();
  const preferences = createLocalToolPreferences(storage);

  assert.equal(preferences.set("ui.home", false), true);
  assert.deepEqual([...values], [[homeKey, "0"]]);
  assert.equal(preferences.get("ui.home"), false);
  assert.equal(preferences.get("ui.keys"), true);

  assert.equal(preferences.set("ui.keys", false), true);
  assert.equal(preferences.set("ui.home", true), true);
  assert.deepEqual([...values], [[homeKey, "1"], [keysKey, "0"]]);

  const reopened = createLocalToolPreferences(storage);
  assert.equal(reopened.get("ui.home"), true);
  assert.equal(reopened.get("ui.keys"), false);
  assert.equal(reopened.set("ui.keys", true), true);
  assert.equal(values.get(keysKey), "1");
});

test("palette persists and refreshes independently of home and shortcut presets", () => {
  const { storage, values } = fakeStorage({ [homeKey]: "1", [keysKey]: "0" });
  const preferences = createLocalToolPreferences(storage);
  assert.equal(preferences.set("ui.palette", false), true);
  assert.deepEqual([...values], [[homeKey, "1"], [keysKey, "0"], [paletteKey, "0"]]);

  const reopened = createLocalToolPreferences(storage);
  const snapshots: boolean[] = [];
  reopened.subscribe(() => snapshots.push(reopened.get("ui.palette")));
  assert.equal(reopened.get("ui.palette"), false);
  assert.equal(reopened.get("ui.home"), true);
  assert.equal(reopened.get("ui.keys"), false);

  values.set(paletteKey, "1");
  reopened.refresh();
  reopened.refresh();
  assert.deepEqual(snapshots, [true]);

  assert.equal(reopened.set("ui.palette", false), true);
  assert.equal(reopened.set("ui.palette", true), true);
  assert.deepEqual(snapshots, [true, false, true]);
  assert.deepEqual([...values], [[homeKey, "1"], [keysKey, "0"], [paletteKey, "1"]]);
});

test("successful writes and refreshes notify subscribers only when values change", () => {
  const { storage, values } = fakeStorage({ [homeKey]: "1", [keysKey]: "1" });
  const preferences = createLocalToolPreferences(storage);
  const snapshots: boolean[][] = [];
  const unsubscribe = preferences.subscribe(() => {
    snapshots.push([preferences.get("ui.home"), preferences.get("ui.keys")]);
  });
  assert.deepEqual(snapshots, []);

  assert.equal(preferences.set("ui.home", false), true);
  assert.deepEqual(snapshots, [[false, true]]);
  preferences.set("ui.home", false);
  preferences.refresh();
  assert.deepEqual(snapshots, [[false, true]]);

  values.set(keysKey, "0");
  preferences.refresh();
  preferences.refresh();
  assert.deepEqual(snapshots, [[false, true], [false, false]]);

  values.clear();
  preferences.refresh();
  assert.equal(preferences.get("ui.home"), true);
  assert.equal(preferences.get("ui.keys"), true);
  assert.deepEqual(snapshots.at(-1), [true, true]);
});

test("unsubscribing removes only that listener for later writes and refreshes", () => {
  const { storage, values } = fakeStorage();
  const preferences = createLocalToolPreferences(storage);
  let removedCalls = 0;
  let activeCalls = 0;
  const unsubscribe = preferences.subscribe(() => { removedCalls++; });
  preferences.subscribe(() => { activeCalls++; });
  preferences.set("ui.home", false);
  assert.equal(removedCalls, 1);
  assert.equal(activeCalls, 1);

  unsubscribe();
  preferences.set("ui.home", true);
  values.set(keysKey, "0");
  preferences.refresh();
  assert.equal(removedCalls, 1);
  assert.equal(activeCalls, 3);
});

test("failed writes preserve stored and effective values without notifying", () => {
  const { storage, values, failures } = fakeStorage({ [homeKey]: "0" });
  const preferences = createLocalToolPreferences(storage);
  let calls = 0;
  preferences.subscribe(() => { calls++; });
  failures.write = true;

  assert.equal(preferences.set("ui.home", true), false);
  assert.equal(preferences.set("ui.keys", false), false);
  assert.deepEqual([...values], [[homeKey, "0"]]);
  assert.equal(preferences.get("ui.home"), false);
  assert.equal(preferences.get("ui.keys"), true);
  assert.equal(calls, 0);

  failures.write = false;
  assert.equal(preferences.set("ui.home", true), true);
  assert.equal(values.get(homeKey), "1");
  assert.equal(calls, 1);
});

test("corrupt encodings fall back independently without repairing storage", () => {
  for (const corrupt of ["", "false", "00", " 0", "2"]) {
    const { storage, values } = fakeStorage({ [homeKey]: corrupt, [keysKey]: "0" });
    const preferences = createLocalToolPreferences(storage);
    assert.equal(preferences.get("ui.home"), true, JSON.stringify(corrupt));
    assert.equal(preferences.get("ui.keys"), false);

    values.set(homeKey, "0");
    values.set(keysKey, corrupt);
    preferences.refresh();
    assert.equal(preferences.get("ui.home"), false);
    assert.equal(preferences.get("ui.keys"), true, JSON.stringify(corrupt));
    assert.deepEqual([...values], [[homeKey, "0"], [keysKey, corrupt]]);
  }
});

test("storage read errors use defaults and a later refresh restores stored values", () => {
  const { storage, failures } = fakeStorage({ [homeKey]: "0", [keysKey]: "0" });
  failures.read = true;
  const preferences = createLocalToolPreferences(storage);
  assert.equal(preferences.get("ui.home"), true);
  assert.equal(preferences.get("ui.keys"), true);

  failures.read = false;
  preferences.refresh();
  assert.equal(preferences.get("ui.home"), false);
  assert.equal(preferences.get("ui.keys"), false);

  failures.read = true;
  preferences.refresh();
  assert.equal(preferences.get("ui.home"), true);
  assert.equal(preferences.get("ui.keys"), true);
});
