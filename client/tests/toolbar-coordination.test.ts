import assert from "node:assert/strict";
import test from "node:test";
import { applyToolbarReview, toolbarLockName, type ToolbarLock } from "../src/lib/toolbar-coordination.ts";
import { createToolbarPreferences } from "../src/lib/toolbar-preferences.ts";
import { createLocalToolPreferences } from "../src/lib/local-tool-preferences.ts";

const incoming = { autoHide: false, stats: true, encoder: false };

function fixture() {
  const values = new Map<string, string>();
  const grants: Array<() => void> = [];
  const names: string[] = [];
  const lock: ToolbarLock = (name, _signal, run) => new Promise((resolve, reject) => {
    names.push(name);
    grants.push(() => {
      try { resolve(run()); } catch (error) { reject(error); }
    });
  });
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const open = (manager: ToolbarLock | null = lock) => createToolbarPreferences(storage, manager);
  const consent = createLocalToolPreferences(storage, false, lock);
  function grant() {
    const next = grants.shift();
    assert.ok(next);
    next();
  }
  return { values, names, open, grant, consent };
}

function review(store: ReturnType<typeof createToolbarPreferences>) {
  const saved = { toolbar: store.get(), controller: new AbortController() };
  const active: { current: typeof saved | null } = { current: saved };
  const pending: typeof active = { current: null };
  let restores = 0;
  let allowed = true;
  const apply = () => applyToolbarReview(store, saved, incoming, active, pending,
    snapshot => allowed && store.matches(snapshot.toolbar),
    snapshot => { restores++; return snapshot; });
  return { saved, active, pending, apply, restores: () => restores, revoke: () => { allowed = false; } };
}

test("queued import sees manual write before storage events and preserves both keys", async () => {
  const { open, grant, names, values } = fixture();
  const manual = open(), plan = review(open());
  const toggle = manual.set({ stats: false });
  const apply = plan.apply();
  assert.deepEqual(names, [toolbarLockName, toolbarLockName]);
  assert.equal(values.size, 0);
  grant();
  assert.equal(await toggle, true);
  const latest = new Map(values);
  grant();
  assert.equal(await apply, "stale");
  assert.deepEqual(values, latest);
  assert.equal(plan.restores(), 0);
});

test("manual toggle queued behind import merges only the selected field", async () => {
  const { open, grant } = fixture();
  const plan = review(open()), manual = open();
  const apply = plan.apply();
  const toggle = manual.set({ stats: false });
  grant();
  assert.equal(await apply, "applied");
  assert.equal(plan.restores(), 1);
  grant();
  assert.ok(await toggle);
  assert.deepEqual(open().get(), { ...incoming, stats: false });
});

test("no Web Locks blocks even device-only restore and cannot overwrite a concurrent import", async () => {
  const { open, values, grant } = fixture();
  const store = open(null);
  const plan = review(store);
  assert.equal(await plan.apply(), "unsupported");
  assert.equal(values.size, 0);
  assert.equal(plan.restores(), 0);
  assert.equal(await store.applyReviewed({ before: store.get(), signal: new AbortController().signal,
    begin: () => true, finish: assert.fail }), "unsupported");
  const restore = review(open()).apply();
  assert.equal(await store.set({ encoder: false }), false);
  grant();
  assert.equal(await restore, "applied");
  assert.equal(await store.set({ stats: false }), false);
  assert.deepEqual(open().get(), incoming);
});

test("consent and restore share one queue, even before storage events", async () => {
  const { open, values, grant, consent, names } = fixture();
  assert.equal(consent.set("ui.backup", true), false);
  const enable = consent.setBackup(true);
  assert.equal(values.size, 0);
  grant();
  assert.ok(await enable);
  const approval = consent.backupApproval();
  assert.ok(approval);
  const store = open();
  const disable = consent.setBackup(false);
  const restore = store.applyReviewed({ before: store.get(), after: incoming, signal: new AbortController().signal,
    begin: () => consent.backupApproval() === approval, finish: assert.fail });
  assert.deepEqual(names, Array(3).fill(toolbarLockName));
  assert.equal(consent.backupApproval(), approval);
  grant();
  assert.ok(await disable);
  grant();
  assert.equal(await restore, "stale");
  assert.equal(values.has(toolbarLockName), false);
});

test("queued opt-in and toolbar edits honor cancellation even on a late grant", async () => {
  const { open, grant, values, consent } = fixture();
  const controller = new AbortController();
  const toggle = consent.setBackup(true, controller.signal);
  const edit = open().set(incoming, controller.signal);
  controller.abort();
  grant();
  grant();
  assert.deepEqual(await Promise.all([toggle, edit]), [false, false]);
  assert.equal(values.size, 0);
});

test("unsupported consent can only revoke, with verified persistence", async () => {
  const key = "rete.ui.backup.v1";
  let raw = "1", blocked = true;
  const preferences = createLocalToolPreferences({
    getItem: name => name === key ? raw : null,
    setItem(name, value) { if (!blocked && name === key) raw = value; },
  }, false, null);
  assert.equal(preferences.set("ui.backup", false), false);
  assert.equal(await preferences.setBackup(false), false);
  assert.ok(preferences.backupApproval());
  blocked = false;
  assert.ok(await preferences.setBackup(false));
  assert.equal(await preferences.setBackup(true), false);
  assert.equal(raw, "0");
  assert.equal(preferences.backupApproval(), null);
  assert.equal(await preferences.setBackup(false, AbortSignal.abort()), false);
});

test("a queued opt-in cannot silently renew after consent ABA", async () => {
  const { consent, grant, values } = fixture();
  const key = "rete.ui.backup.v1";
  values.set(key, "0");
  const enable = consent.setBackup(true);
  values.set("rete.ui.backup.generation.v1", "d".repeat(32));
  values.set(key, "1");
  values.set(key, "0");
  grant();
  assert.equal(await enable, false);
  assert.equal(values.get(key), "0");
});

for (const mode of ["abort", "unmount", "inactive", "scope"]) {
  test(`queued review rejects ${mode} even if the callback still runs`, async () => {
    const { open, grant, values } = fixture();
    const plan = review(open());
    const apply = plan.apply();
    if (mode === "abort") plan.saved.controller.abort();
    if (mode === "unmount") plan.pending.current = null;
    if (mode === "inactive") plan.active.current = null;
    if (mode === "scope") plan.revoke();
    grant();
    assert.equal(await apply, mode === "abort" || mode === "unmount" ? undefined : "stale");
    assert.equal(values.size, 0);
    assert.equal(plan.restores(), 0);
  });
}

test("change after grant but before completion cannot report success", async () => {
  const { open, grant } = fixture();
  const plan = review(open());
  const apply = plan.apply();
  const toggle = open().set({ stats: false });
  grant();
  grant();
  assert.equal(await apply, "stale");
  assert.ok(await toggle);
  assert.equal(plan.restores(), 1);
});

test("failure after generation rotation prevents device writes and invalidates review", async () => {
  const values = new Map<string, string>();
  const store = createToolbarPreferences({
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (key === "rete.toolbarPreferences.v1") throw Error("quota");
      values.set(key, value);
    },
  }, async (_name, _signal, run) => run());
  const plan = review(store);
  assert.equal(await plan.apply(), "toolbarFailed");
  assert.equal(plan.restores(), 0);
  assert.equal(values.size, 1);
  assert.equal(store.matches(plan.saved.toolbar), false);
});
