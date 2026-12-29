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

test("missing preferences and unavailable storage keep legacy tools enabled and backup disabled", () => {
  const { storage, values } = fakeStorage();
  for (const source of [storage, null]) {
    const preferences = createLocalToolPreferences(source);
    assert.equal(preferences.get("ui.home"), true);
    assert.equal(preferences.get("ui.keys"), true);
    assert.equal(preferences.get("ui.palette"), true);
    assert.equal(preferences.get("ui.backup"), false);
  }
  assert.equal(values.size, 0);
});

test("backup reads durable opt-in before a storage event or final effect", () => {
  const key = "rete.ui.backup.v1";
  const { storage, values, failures } = fakeStorage({ [key]: "1" });
  const preferences = createLocalToolPreferences(storage);
  assert.equal(preferences.get("ui.backup"), true);
  values.delete(key);
  assert.equal(preferences.get("ui.backup"), false);
  values.set(key, "1");
  failures.read = true;
  assert.equal(preferences.get("ui.backup"), false);
});

test("snippet access rechecks persisted consent before storage events and rejects stale panels", () => {
  const key = "rete.ui.snippets.v1";
  const { storage, values, failures } = fakeStorage({ [key]: "1" });
  const preferences = createLocalToolPreferences(storage);
  const generation = preferences.snippetPanelKey();
  assert.ok(generation !== null);
  let notifications = 0;
  preferences.subscribe(() => { notifications++; });
  assert.equal(preferences.snippetAccessAllowed(generation), true);
  failures.read = true;
  assert.equal(preferences.snippetAccessAllowed(generation), false);
  failures.read = false;
  values.delete(key);
  assert.equal(preferences.snippetAccessAllowed(generation), false);
  values.set(key, "0");
  assert.equal(preferences.snippetAccessAllowed(generation), false);
  assert.equal(preferences.snippetPanelKey(), generation);
  assert.equal(notifications, 0);

  values.set(key, "1");
  preferences.refresh({ key, newValue: "0" });
  const reopened = preferences.snippetPanelKey();
  assert.ok(reopened !== null);
  assert.equal(preferences.snippetAccessAllowed(generation), false);
  assert.equal(preferences.snippetAccessAllowed(reopened), true);
});

test("fresh snippet consent after clear invalidates the old panel before notification", () => {
  const key = "rete.ui.snippets.v1";
  const tokenKey = "rete.ui.snippets.generation.v1";
  const { storage, values } = fakeStorage();
  const first = createLocalToolPreferences(storage);
  assert.equal(first.set("ui.snippets", true), true);
  const original = values.get(tokenKey);
  assert.match(original!, /^[0-9a-f]{32}$/);
  assert.deepEqual([...values], [[tokenKey, original], [key, "1"]]);
  const panel = first.snippetPanelKey();
  assert.ok(panel !== null);
  assert.equal(first.snippetAccessAllowed(panel), true);
  let notifications = 0;
  first.subscribe(() => { notifications++; });

  values.clear();
  const second = createLocalToolPreferences(storage);
  assert.equal(second.set("ui.snippets", true), true);
  const renewed = values.get(tokenKey);
  assert.match(renewed!, /^[0-9a-f]{32}$/);
  assert.notEqual(renewed, original);
  assert.equal(first.snippetAccessAllowed(panel), false);
  assert.equal(first.snippetPanelKey(), panel);
  assert.equal(notifications, 0);
  first.refresh();
  assert.equal(notifications, 1);
  const fresh = first.snippetPanelKey();
  assert.ok(fresh !== null && fresh !== panel);
  assert.equal(first.snippetAccessAllowed(fresh), true);
});

test("rapid snippet re-enable in another window invalidates the panel without a storage event", () => {
  const { storage } = fakeStorage({ "rete.ui.snippets.v1": "1" });
  const a = createLocalToolPreferences(storage);
  const b = createLocalToolPreferences(storage);
  assert.equal(a.set("ui.snippets", true), true);
  const snapshots: (number | null)[] = [];
  a.subscribe(() => snapshots.push(a.snippetPanelKey()));

  // Exercise both a legacy tokenless panel and a previously renewed panel.
  for (let cycle = 0; cycle < 2; cycle++) {
    const previous = a.snippetPanelKey();
    assert.ok(previous !== null);
    assert.equal(a.snippetAccessAllowed(previous), true);
    assert.equal(b.set("ui.snippets", false), true);
    assert.equal(b.set("ui.snippets", true), true);
    assert.equal(a.snippetAccessAllowed(previous), false);
    assert.equal(a.snippetPanelKey(), previous);
    assert.equal(snapshots.length, cycle);

    a.refresh();
    const fresh = a.snippetPanelKey();
    assert.ok(fresh !== null && fresh !== previous);
    assert.equal(a.snippetAccessAllowed(previous), false);
    assert.equal(a.snippetAccessAllowed(fresh), true);
    assert.equal(b.set("ui.snippets", true), true);
    a.refresh();
    assert.equal(snapshots.length, cycle + 1);
    assert.equal(snapshots[cycle], fresh);
  }
});

test("denied snippet generation reads cannot grant legacy access or retain the panel on refresh", () => {
  const key = "rete.ui.snippets.v1";
  const { storage } = fakeStorage({ [key]: "1" });
  let denied = false;
  const preferences = createLocalToolPreferences({
    ...storage,
    getItem(name) {
      if (denied && name !== key) throw new Error("generation blocked");
      return storage.getItem(name);
    },
  });
  const previous = preferences.snippetPanelKey();
  assert.ok(previous !== null);
  denied = true;
  assert.equal(preferences.snippetAccessAllowed(previous), false);
  preferences.refresh();
  assert.equal(preferences.snippetPanelKey(), null);
  denied = false;
  preferences.refresh();
  assert.notEqual(preferences.snippetPanelKey(), previous);
  assert.equal(preferences.snippetAccessAllowed(previous), false);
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

test("backup approval expires before queued events after re-enable or clear in another tab", () => {
  const key = "rete.ui.backup.v1";
  const generation = "rete.ui.backup.generation.v1";
  const { storage, values, failures } = fakeStorage();
  const first = createLocalToolPreferences(storage);
  const second = createLocalToolPreferences(storage);
  assert.ok(first.set("ui.backup", true));
  for (const clear of [false, true]) {
    const previous = first.backupApproval();
    assert.ok(previous);
    const token = values.get(generation);
    assert.match(token!, /^[0-9a-f]{32}$/);
    if (clear) values.clear();
    else assert.ok(second.set("ui.backup", false));
    assert.ok(second.set("ui.backup", true));
    assert.notEqual(values.get(generation), token);
    assert.equal(first.get("ui.backup"), true);
    assert.equal(first.backupApproval(), null);
    first.refresh();
    const fresh = first.backupApproval();
    assert.ok(fresh && fresh !== previous);
    assert.ok(second.set("ui.backup", true));
    assert.equal(first.backupApproval(), fresh);
    first.refresh(clear ? { key: null, newValue: null } : { key, newValue: "0" });
    assert.ok(first.backupApproval());
    assert.notEqual(first.backupApproval(), fresh);
  }
  failures.read = true;
  assert.equal(first.backupApproval(), null);
  failures.read = false;
  values.set(generation, "broken");
  first.refresh();
  assert.equal(first.get("ui.backup"), false);
  assert.equal(first.backupApproval(), null);
});

test("backup never publishes opt-in if generation cannot be saved", () => {
  const { storage, values } = fakeStorage();
  const prefs = createLocalToolPreferences({
    ...storage,
    setItem(key, value) {
      if (!key.includes(".generation.")) storage.setItem(key, value);
    },
  });
  assert.equal(prefs.set("ui.backup", true), false);
  assert.equal(prefs.backupApproval(), null);
  assert.equal(values.size, 0);
});
