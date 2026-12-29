import assert from "node:assert/strict";
import test from "node:test";
import { createToolbarPreferences } from "../src/lib/toolbar-preferences.ts";

const storageKey = "rete.toolbarPreferences.v1";
const defaults = { autoHide: true, stats: true, encoder: true };
const changed = { autoHide: false, stats: true, encoder: false };

test("persists a frozen copy and restores it on restart without redundant writes", async () => {
  const values = new Map<string, string>();
  let writes = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (key === storageKey) writes++;
      values.set(key, value);
    },
  };
  const store = createToolbarPreferences(storage, async (_name, _signal, run) => run());
  const initial = store.get();
  assert.deepEqual(initial, defaults);
  assert.ok(Object.isFrozen(initial));
  assert.equal(await store.set({ ...defaults }), true);
  assert.strictEqual(store.get(), initial);

  const input = { ...changed };
  assert.equal(await store.set(input), true);
  const snapshot = store.get();
  assert.notStrictEqual(snapshot, input);
  assert.ok(Object.isFrozen(snapshot));
  input.encoder = true;
  assert.deepEqual(snapshot, changed);
  assert.equal(await store.set({ ...changed }), true);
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

test("read failure uses defaults and cannot overwrite unknown settings", async () => {
  let writes = 0;
  const store = createToolbarPreferences({
    getItem() { throw new Error("read denied"); },
    setItem() { writes++; },
  }, async (_name, _signal, run) => run());
  assert.deepEqual(store.get(), defaults);
  assert.equal(await store.set(changed), false);
  const snapshot = store.get();
  const unsubscribe = store.subscribe(() => assert.fail("failed write notified"));
  assert.equal(await store.set(defaults), false);
  assert.equal(writes, 0);
  assert.strictEqual(store.get(), snapshot);
  unsubscribe();

  const unavailable = createToolbarPreferences(null);
  assert.equal(await unavailable.set(defaults), false);
  assert.equal(await unavailable.set(changed), false);
  assert.deepEqual(unavailable.get(), defaults);
});

test("silent toolbar write failure cannot publish the requested settings", async () => {
  const values = new Map<string, string>();
  const store = createToolbarPreferences({
    getItem: key => values.get(key) ?? null,
    setItem(key, value) { if (key !== storageKey) values.set(key, value); },
  }, async (_name, _signal, run) => run());
  assert.equal(await store.set(changed), false);
  assert.deepEqual(store.get(), defaults);
});

test("subscribers see the committed snapshot and can unsubscribe", async () => {
  const store = sharedStorage().open();
  const snapshots: ReturnType<typeof store.get>[] = [];
  const unsubscribe = store.subscribe(() => snapshots.push(store.get()));
  assert.equal(await store.set(changed), true);
  assert.equal(await store.set(changed), true);
  unsubscribe();
  assert.equal(await store.set(defaults), true);
  assert.deepEqual(snapshots, [changed]);
});

function sharedStorage() {
  const values = new Map<string, string>();
  let denied = false;
  const storage = {
    getItem(key: string) {
      if (denied) throw new Error("read denied");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) { values.set(key, value); },
  };
  return { values, open: () => createToolbarPreferences(storage, async (_name, _signal, run) => run()), deny: () => { denied = true; } };
}

function apply(store: ReturnType<typeof createToolbarPreferences>, after: typeof defaults, before: typeof defaults) {
  return store.applyReviewed({ before, after, signal: new AbortController().signal, begin: () => true, finish: () => true });
}

test("confirmation before storage delivery preserves another tab's changes until fresh review", async () => {
  const { values, open } = sharedStorage();
  const a = open(), b = open();
  const preview = a.refresh();
  assert.ok(a.matches(preview));
  const other = { ...defaults, stats: false };
  assert.ok(await b.set(other));
  assert.strictEqual(a.get(), preview);
  const before = new Map(values);
  assert.equal(await apply(a, changed, preview), "stale");
  assert.deepEqual(values, before);
  const fresh = a.refresh();
  assert.deepEqual(fresh, other);
  assert.equal(await apply(a, changed, fresh), "applied");
  assert.ok(a.matches(a.get()));
});

test("reverted writes, queued events and clear invalidate even equal defaults", async () => {
  const { open } = sharedStorage();
  const a = open(), b = open();
  assert.ok(await b.set(changed) && await b.set(defaults));
  const preview = a.refresh();
  assert.ok(await b.set(changed) && await b.set(defaults));
  assert.equal(a.matches(preview), false);
  for (const key of [storageKey, null]) {
    const fresh = a.refresh();
    assert.deepEqual(fresh, defaults);
    assert.ok(a.matches(fresh));
    a.refresh({ key: "unrelated" });
    assert.ok(a.matches(fresh));
    a.refresh({ key });
    assert.equal(a.matches(fresh), false);
  }
});

test("missing, corrupt or unreadable storage cannot authorize a reviewed write", async () => {
  for (const mode of ["remove", "corrupt", "denied"]) {
    const { values, open, deny } = sharedStorage();
    const a = open();
    assert.ok(await a.set(changed));
    const saved = a.refresh();
    if (mode === "remove") values.delete(storageKey);
    else if (mode === "corrupt") values.set(storageKey, "{");
    else deny();
    const before = new Map(values);
    assert.equal(await apply(a, defaults, saved), "stale");
    assert.deepEqual(values, before);
    const fresh = a.refresh();
    assert.equal(a.matches(fresh), mode === "remove");
    assert.deepEqual(values, before);
  }
  const unavailable = createToolbarPreferences(null);
  assert.equal(unavailable.matches(unavailable.refresh()), false);
});
