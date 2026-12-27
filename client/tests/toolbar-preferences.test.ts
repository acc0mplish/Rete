import assert from "node:assert/strict";
import test from "node:test";
import { createToolbarPreferences } from "../src/lib/toolbar-preferences.ts";

const storageKey = "rete.toolbarPreferences.v1";
const defaults = { autoHide: true, stats: true, encoder: true };
const changed = { autoHide: false, stats: true, encoder: false };

test("persists a frozen copy and restores it on restart without redundant writes", () => {
  const values = new Map<string, string>();
  let writes = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      writes++;
      values.set(key, value);
    },
  };
  const store = createToolbarPreferences(storage);
  const initial = store.get();
  assert.deepEqual(initial, defaults);
  assert.ok(Object.isFrozen(initial));
  assert.equal(store.set({ ...defaults }), true);
  assert.strictEqual(store.get(), initial);

  const input = { ...changed };
  assert.equal(store.set(input), true);
  const snapshot = store.get();
  assert.notStrictEqual(snapshot, input);
  assert.ok(Object.isFrozen(snapshot));
  input.encoder = true;
  assert.deepEqual(snapshot, changed);
  assert.equal(store.set({ ...changed }), true);
  assert.strictEqual(store.get(), snapshot);
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(values.get(storageKey)!), changed);

  const restarted = createToolbarPreferences(storage).get();
  assert.deepEqual(restarted, changed);
  assert.ok(Object.isFrozen(restarted));
});

test("rejects malformed JSON and values without exactly three boolean fields", () => {
  for (const invalid of [
    "{", "null", "true", "[]", "{}",
    '{"autoHide":false,"stats":true}',
    '{"autoHide":false,"stats":true,"encoder":false,"extra":true}',
    '{"autoHide":false,"stats":true,"other":false}',
    '{"autoHide":"false","stats":true,"encoder":false}',
    '{"autoHide":false,"stats":1,"encoder":false}',
    '{"autoHide":false,"stats":true,"encoder":null}',
  ]) {
    const store = createToolbarPreferences({ getItem: () => invalid, setItem: assert.fail });
    assert.deepEqual(store.get(), defaults, invalid);
  }
});

test("read failure uses defaults and failed writes preserve state without notifying", () => {
  let writeFails = false;
  const store = createToolbarPreferences({
    getItem() { throw new Error("read denied"); },
    setItem() { if (writeFails) throw new Error("write denied"); },
  });
  assert.deepEqual(store.get(), defaults);
  assert.equal(store.set(changed), true);
  const snapshot = store.get();
  const unsubscribe = store.subscribe(() => assert.fail("failed write notified"));
  writeFails = true;
  assert.equal(store.set(defaults), false);
  assert.strictEqual(store.get(), snapshot);
  unsubscribe();

  const unavailable = createToolbarPreferences(null);
  assert.equal(unavailable.set(defaults), true);
  assert.equal(unavailable.set(changed), false);
  assert.deepEqual(unavailable.get(), defaults);
});

test("subscribers see the committed snapshot and can unsubscribe", () => {
  const store = createToolbarPreferences({ getItem: () => null, setItem() {} });
  const snapshots: ReturnType<typeof store.get>[] = [];
  const unsubscribe = store.subscribe(() => snapshots.push(store.get()));
  assert.equal(store.set(changed), true);
  assert.equal(store.set(changed), true);
  unsubscribe();
  assert.equal(store.set(defaults), true);
  assert.deepEqual(snapshots, [changed]);
});
