import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalToolPreferences,
  HISTORY_GENERATION_KEY,
  localToolPreferences,
  type LocalTool,
} from "../src/lib/local-tool-preferences.ts";

const switches = [
  ["ui.minimap", "rete.ui.minimap.v1"],
  ["ui.history", "rete.ui.history.v1"],
  ["ui.workspace", "rete.ui.workspace.v1"],
  ["ui.snippets", "rete.ui.snippets.v1"],
  ["ui.power-state", "rete.ui.power-state.v1"],
  ["ui.backup", "rete.ui.backup.v1"],
] as const;

function storageFixture() {
  const values = new Map<string, string>();
  const writes: [string, string][] = [];
  const blocked = { read: false, write: false };
  const storage = {
    getItem(key: string) {
      if (blocked.read) throw new Error("read blocked");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (blocked.write) throw new Error("write blocked");
      writes.push([key, value]);
      values.set(key, value);
    },
  };
  return { storage, values, writes, blocked };
}

for (const [tool, key] of switches) {
  test(`${tool} preserves its exact preference format across restart`, () => {
    const { storage, values, writes } = storageFixture();
    const preferences = createLocalToolPreferences(storage);
    assert.equal(preferences.get(tool), false);

    const changes: boolean[] = [];
    preferences.subscribe(() => changes.push(preferences.get(tool)));
    assert.equal(preferences.set(tool, true), true);
    const metadata: [string, string][] = [];
    if (tool === "ui.history" || tool === "ui.snippets" || tool === "ui.backup") {
      const generationKey = {
        "ui.history": HISTORY_GENERATION_KEY,
        "ui.snippets": "rete.ui.snippets.generation.v1",
        "ui.backup": "rete.ui.backup.generation.v1",
      }[tool];
      const generation = values.get(generationKey);
      assert.match(generation!, /^[0-9a-f]{32}$/);
      metadata.push([generationKey, generation!]);
    }
    assert.equal(preferences.set(tool, true), true);
    assert.deepEqual(changes, [true]);
    assert.deepEqual([...values], [...metadata, [key, "1"]]);

    const restarted = createLocalToolPreferences(storage);
    for (const [otherTool] of switches) assert.equal(restarted.get(otherTool), otherTool === tool);
    assert.equal(restarted.set(tool, false), true);
    assert.deepEqual([...values], [...metadata, [key, "0"]]);
    assert.equal(createLocalToolPreferences(storage).get(tool), false);

    if (tool === "ui.backup") {
      const [generationKey, initial] = metadata[0]!;
      assert.deepEqual(writes, [...metadata, [key, "1"], [key, "0"]]);
      assert.equal(restarted.backupApproval(), null);
      assert.equal(restarted.set(tool, true), true);
      const renewed = values.get(generationKey);
      assert.match(renewed!, /^[0-9a-f]{32}$/);
      assert.notEqual(renewed, initial);
      assert.deepEqual(writes.slice(3), [[generationKey, renewed], [key, "1"]]);
      assert.deepEqual([...values], [[generationKey, renewed], [key, "1"]]);
      assert.equal(createLocalToolPreferences(storage).get(tool), true);
    }
  });

  test(`${tool} handles invalid values and storage failures`, () => {
    const { storage, values, blocked } = storageFixture();
    const preferences = createLocalToolPreferences(storage);
    const changes: boolean[] = [];
    preferences.subscribe(() => changes.push(preferences.get(tool)));
    for (const invalid of ["", "0", "true", "01", " 1", "1 "]) {
      values.set(key, invalid);
      preferences.refresh();
      assert.equal(preferences.get(tool), false);
      assert.equal(values.get(key), invalid);
    }
    assert.deepEqual(changes, []);

    values.set(key, "1");
    blocked.read = true;
    preferences.refresh();
    assert.equal(preferences.get(tool), false);
    blocked.read = false;
    preferences.refresh();
    assert.equal(preferences.get(tool), true);

    blocked.write = true;
    assert.equal(preferences.set(tool, false), false);
    assert.equal(preferences.get(tool), true);
    assert.equal(values.get(key), "1");
    blocked.read = true;
    preferences.refresh();
    assert.deepEqual(changes, [true, false]);

    const unavailable = createLocalToolPreferences(null);
    assert.equal(unavailable.get(tool), false);
    assert.equal(unavailable.set(tool, true), false);
  });
}

test("history re-enable checks durable state and publishes the generation before ON", () => {
  const { storage, values } = storageFixture();
  const writes: string[] = [];
  let blocked = false;
  const preferences = createLocalToolPreferences({
    ...storage,
    setItem(key, value) {
      if (blocked && key === HISTORY_GENERATION_KEY) throw new Error("blocked");
      writes.push(key);
      storage.setItem(key, value);
    },
  });
  const key = "rete.ui.history.v1";
  assert.equal(preferences.set("ui.history", true), true);
  const initial = values.get(HISTORY_GENERATION_KEY);
  values.set(key, "0");
  assert.equal(preferences.set("ui.history", true), true);
  assert.notEqual(values.get(HISTORY_GENERATION_KEY), initial);
  assert.deepEqual(writes, [HISTORY_GENERATION_KEY, key, HISTORY_GENERATION_KEY, key]);
  blocked = true;
  assert.equal(preferences.set("ui.history", false), true);
  assert.equal(preferences.set("ui.history", true), false);
  assert.equal(values.get(key), "0");
  assert.equal(preferences.get("ui.history"), false);
});

test("browser preferences refresh observed switches on other tabs' storage events", () => {
  const { storage, values } = storageFixture();
  const otherTab = createLocalToolPreferences(storage);
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const fakeWindow = Object.assign(new EventTarget(), { localStorage: storage });
  function dispatch(key: string | null, storageArea = storage, newValue = key === null ? null : storageArea.getItem(key)) {
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea, newValue }));
  }

  Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
  try {
    const preferences = localToolPreferences();
    const changes: boolean[][] = [];
    const snapshot = () => switches.map(([tool]) => preferences.get(tool));
    assert.deepEqual(snapshot(), switches.map(() => false));
    const unsubscribe = preferences.subscribe(() => changes.push(snapshot()));

    for (const [tool] of switches) assert.equal(otherTab.set(tool, true), true);
    dispatch(switches[0][1], storageFixture().storage);
    dispatch("unrelated");
    assert.deepEqual(changes, []);
    for (const [, key] of switches) dispatch(key);
    assert.deepEqual(changes, [switches.map(() => true)]);
    for (const [index, [tool, key]] of switches.entries()) {
      assert.equal(otherTab.set(tool, false), true);
      dispatch(key);
      assert.deepEqual(changes.at(-1), switches.map((_, position) => position > index));
    }
    for (const [tool] of switches) assert.equal(otherTab.set(tool, true), true);
    dispatch(null);
    assert.deepEqual(changes.at(-1), switches.map(() => true));

    values.clear();
    dispatch(null);
    assert.deepEqual(changes.at(-1), switches.map(() => false));
    const changeCount = changes.length;
    unsubscribe();
    assert.equal(otherTab.set("ui.history", true), true);
    dispatch("rete.ui.history.v1");
    assert.equal(preferences.get("ui.history"), true);
    assert.equal(changes.length, changeCount);

    const key = "rete.ui.snippets.v1";
    otherTab.set("ui.snippets", true);
    dispatch(key);
    const before = preferences.snippetPanelKey();
    assert.notEqual(before, null);
    const keys: (number | null)[] = [];
    const stop = preferences.subscribe(() => keys.push(preferences.snippetPanelKey()));
    otherTab.set("ui.snippets", false);
    otherTab.set("ui.snippets", true);
    dispatch(key, storage, "0");
    dispatch(key, storage, "1");
    // React may render only the final snapshot of both notifications.
    const after = preferences.snippetPanelKey();
    assert.notEqual(after, null);
    assert.notEqual(after, before);
    assert.deepEqual(keys, [null, after]);
    otherTab.set("ui.snippets", false);
    dispatch(key, storage, "1");
    assert.equal(preferences.snippetPanelKey(), null);
    stop();
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("history access fails closed without publishing a preference snapshot", () => {
  const { storage, values, blocked } = storageFixture();
  const preferences = createLocalToolPreferences(storage, false);
  assert.equal(preferences.set("ui.history", true), true);
  let notifications = 0;
  preferences.subscribe(() => { notifications++; });
  assert.equal(preferences.historyAccessAllowed(), true);
  blocked.read = true;
  assert.equal(preferences.historyAccessAllowed(), false);
  blocked.read = false;
  values.clear();
  assert.equal(preferences.historyAccessAllowed(), false);
  values.set("rete.ui.history.v1", "true");
  assert.equal(preferences.historyAccessAllowed(), false);
  assert.equal(preferences.get("ui.history"), true);
  assert.equal(notifications, 0);
  preferences.refresh();
  assert.equal(preferences.get("ui.history"), false);
  assert.equal(notifications, 1);
});

test("unknown tools cannot read or write preferences", () => {
  const { storage, values } = storageFixture();
  const preferences = createLocalToolPreferences(storage);
  const unknown = "constructor" as LocalTool;
  assert.equal(preferences.get(unknown), false);
  assert.equal(preferences.set(unknown, true), false);
  assert.equal(preferences.get("ui.keys"), true);
  assert.deepEqual([...values], []);
});
