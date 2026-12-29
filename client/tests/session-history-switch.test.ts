import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalToolPreferences, HISTORY_GENERATION_KEY } from "../src/lib/local-tool-preferences.ts";
import { createBrowserHistory, createHistoryStorage, HISTORY_KEY, refreshHistoryOnStorage } from "../src/lib/session-history-storage.ts";
import {
  createSessionHistorySwitch, HISTORY_RETENTION_MS, observeSessionHistory, type HistoryPhase,
} from "../src/lib/session-history.ts";

function fixture(initial: string | null) {
  const values = new Map<string, string>();
  if (initial !== null) values.set(HISTORY_KEY, initial);
  const shared = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const preferences = createLocalToolPreferences(shared, false);
  const peer = createLocalToolPreferences(shared, false);
  const blocked = { markerRead: false, markerWrite: false };
  let accesses = 0;
  let failRead = false;
  let now = HISTORY_RETENTION_MS * 2;
  const storage = createHistoryStorage(() => ({
    getItem(key) {
      accesses++;
      if (failRead || (blocked.markerRead && key === HISTORY_GENERATION_KEY)) throw new Error("read blocked");
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      accesses++;
      if (blocked.markerWrite && key === HISTORY_GENERATION_KEY) throw new Error("write blocked");
      values.set(key, value);
    },
    removeItem(key) { accesses++; values.delete(key); },
  }), () => now);
  const session: { phase: HistoryPhase } = { phase: "active" };
  const sourceListeners = new Set<() => void>();
  const sessionListeners = new Set<() => void>();
  let expiry: (() => void) | undefined;
  const setRecording = observeSessionHistory(
    {
      get: () => [session],
      subscribe(listener) {
        sourceListeners.add(listener);
        return () => sourceListeners.delete(listener);
      },
    },
    (current) => ({ type: "desktop", phase: current.phase }),
    (_, listener) => {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    (entry, generation): void => { history.refresh(() => storage.append(entry, generation)); },
    { wall: () => now, elapsed: () => now },
    () => preferences.historyAccessAllowed() ? storage.captureGeneration() : null,
  );
  const history = createSessionHistorySwitch(
    preferences.historyAccessAllowed, storage.refresh, setRecording,
    (refresh) => {
      expiry = refresh;
      return () => { expiry = undefined; };
    },
    () => now,
  );
  preferences.subscribe(() => history.refresh());
  history.refresh();
  return {
    history, storage, sourceListeners, sessionListeners, blocked,
    generation: () => values.get(HISTORY_GENERATION_KEY),
    deliverHistoryEvent: (key: string, newValue: string | null) =>
      refreshHistoryOnStorage({ key, newValue }, setRecording, history.refresh),
    stored: () => values.get(HISTORY_KEY),
    disableInOtherTab: () => assert.equal(peer.set("ui.history", false), true),
    enableInOtherTab: () => assert.equal(peer.set("ui.history", true), true),
    peerStorage: createHistoryStorage(() => ({ ...shared, removeItem: key => { values.delete(key); } }), () => now),
    deliverStorageEvent: preferences.refresh,
    accesses: () => accesses,
    expiry: () => expiry,
    blockReads: () => { failRead = true; },
    advance: (ms: number) => { now += ms; },
    setTool: (enabled: boolean) => assert.equal(preferences.set("ui.history", enabled), true),
    transition(phase: HistoryPhase) {
      session.phase = phase;
      sessionListeners.forEach((listener) => listener());
    },
  };
}

test("enabling the tool alone leaves recording consent absent", () => {
  const f = fixture(null);
  assert.equal(f.accesses(), 0);
  f.setTool(true);
  f.transition("ended");
  assert.equal(f.stored(), undefined);
  assert.equal(f.history.getSnapshot().enabled, false);
  assert.equal(f.sourceListeners.size, 0);
});

test("preference switches stop off-home observation and resume persisted consent", () => {
  const prior = JSON.stringify([{
    timestamp: HISTORY_RETENTION_MS * 2 - 1, type: "desktop", durationSeconds: 1, status: "ended",
  }]);
  const f = fixture(prior);
  const unsubscribeHome = f.history.subscribe(() => {});
  f.setTool(true);
  unsubscribeHome();
  assert.equal(f.sessionListeners.size, 1);
  const lateUpdate = [...f.sessionListeners][0]!;
  const lateExpiry = f.expiry()!;
  f.setTool(false);
  assert.equal(f.sourceListeners.size, 0);
  assert.equal(f.sessionListeners.size, 0);
  assert.equal(f.expiry(), undefined);
  const readsBefore = f.accesses();
  f.transition("ended");
  lateUpdate();
  lateExpiry();
  f.history.refresh(() => f.storage.setEnabled(false));
  assert.equal(f.accesses(), readsBefore);
  assert.equal(f.stored(), prior);
  assert.deepEqual(f.history.getSnapshot(), { enabled: false, entries: [], error: false });
  f.transition("active");
  f.setTool(true);
  assert.equal(f.sourceListeners.size, 1);
  f.advance(2_000);
  f.transition("ended");
  assert.equal(f.history.getSnapshot().entries.length, 2);
  assert.equal(f.history.getSnapshot().entries[0]?.durationSeconds, 2);
});

test("session end before the disable event cannot read or append history", () => {
  const f = fixture("[]");
  f.setTool(true);
  assert.equal(f.sessionListeners.size, 1);
  const before = f.accesses();
  f.disableInOtherTab();
  f.transition("ended");
  assert.equal(f.sourceListeners.size, 0);
  assert.equal(f.sessionListeners.size, 0);
  const hidden = f.history.getSnapshot();
  assert.equal(hidden.enabled, false);
  f.history.refresh(() => f.storage.setEnabled(false));
  f.deliverStorageEvent();
  assert.equal(f.history.getSnapshot(), hidden);
  assert.equal(f.accesses(), before);
  assert.equal(f.stored(), "[]");
});

test("delayed OFF then ON restarts observation even when storage already says ON", () => {
  const f = fixture("[]");
  f.setTool(true);
  const original = [...f.sessionListeners][0]!;
  f.advance(5_000);
  f.disableInOtherTab();
  f.advance(10_000);
  f.enableInOtherTab();
  const key = "rete.ui.history.v1";
  f.deliverStorageEvent({ key, newValue: "0" });
  assert.equal(f.sessionListeners.has(original), false);
  assert.equal(f.sessionListeners.size, 1);
  f.advance(2_000);
  f.deliverStorageEvent({ key, newValue: "1" });
  f.transition("ended");
  original();
  assert.deepEqual(f.history.getSnapshot().entries.map(entry => entry.durationSeconds), [2]);
});

for (const boundary of ["tool", "consent"] as const) {
  test(`session ending before either queued ${boundary} event discards the old interval`, () => {
    const f = fixture("[]");
    f.setTool(true);
    const generation = f.generation();
    f.advance(5_000);
    if (boundary === "tool") f.disableInOtherTab();
    else f.peerStorage.setEnabled(false);
    f.advance(10_000);
    if (boundary === "tool") f.enableInOtherTab();
    else f.peerStorage.setEnabled(true);
    assert.notEqual(f.generation(), generation);
    f.transition("ended");
    assert.equal(f.stored(), "[]");
    assert.deepEqual(f.history.getSnapshot().entries, []);
  });
}

for (const key of [HISTORY_KEY, HISTORY_GENERATION_KEY]) {
  test(`queued boundary for ${key} restarts an active session despite current consent`, () => {
    const f = fixture("[]");
    f.setTool(true);
    const old = [...f.sessionListeners][0]!;
    f.advance(5_000);
    f.peerStorage.setEnabled(false);
    f.peerStorage.setEnabled(true);
    f.deliverHistoryEvent(key, key === HISTORY_KEY ? null : f.generation()!);
    assert.equal(f.sessionListeners.has(old), false);
    f.advance(2_000);
    f.deliverHistoryEvent(HISTORY_KEY, "[]");
    f.transition("interrupted");
    old();
    assert.deepEqual(f.history.getSnapshot().entries.map(row => row.durationSeconds), [2]);
  });
}

test("unreadable generation at start or completion discards the interval", () => {
  for (const atStart of [true, false]) {
    const f = fixture("[]");
    f.blocked.markerRead = atStart;
    f.setTool(true);
    f.blocked.markerRead = !atStart;
    f.transition("ended");
    assert.equal(f.stored(), "[]");
  }
});

test("marker failure allows consent deletion but prevents re-enabling", () => {
  const f = fixture("[]");
  f.setTool(true);
  const generation = f.generation();
  f.storage.setEnabled(true);
  assert.equal(f.generation(), generation);
  f.blocked.markerWrite = true;
  f.history.refresh(() => f.storage.setEnabled(false));
  assert.equal(f.stored(), undefined);
  f.history.refresh(() => f.storage.setEnabled(true));
  assert.equal(f.stored(), undefined);
  assert.equal(f.history.getSnapshot().error, true);
  assert.equal(f.sourceListeners.size, 0);
});

test("active read errors keep expiry and explicit opt-out survives tool toggles", () => {
  const row = { timestamp: HISTORY_RETENTION_MS + 10, type: "desktop", durationSeconds: 1, status: "ended" };
  const f = fixture(JSON.stringify([row]));
  f.setTool(true);
  f.blockReads();
  f.history.refresh();
  assert.deepEqual(f.history.getSnapshot(), { enabled: true, entries: [row], error: true });
  f.advance(10);
  f.expiry()!();
  assert.deepEqual(f.history.getSnapshot(), { enabled: true, entries: [], error: true });
  assert.equal(f.expiry(), undefined);
  f.history.refresh(() => f.storage.setEnabled(false));
  assert.equal(f.stored(), undefined);
  assert.equal(f.sourceListeners.size, 0);
  f.setTool(false);
  f.setTool(true);
  assert.equal(f.history.getSnapshot().enabled, false);
});

const row = { timestamp: 100, type: "desktop", durationSeconds: 1, status: "ended" } as const;

function windows(initial = JSON.stringify([row])) {
  const values = new Map([[HISTORY_KEY, initial]]);
  const queue: Array<() => void> = [];
  const writes: string[] = [];
  const blocked = { lock: false, generation: false, deletion: false };
  const reads: string[] = [];
  let locked = false;
  let enabled = true;
  const target = {
    getItem(key: string) {
      reads.push(key);
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (key === HISTORY_GENERATION_KEY && blocked.generation) throw new Error("marker blocked");
      if (key === HISTORY_KEY) writes.push(locked ? "locked" : "unsafe");
      values.set(key, value);
    },
    removeItem(key: string) {
      if (blocked.deletion) throw new Error("delete blocked");
      writes.push(locked ? "locked" : "delete");
      values.delete(key);
    },
  };
  function open(toolEnabled = () => enabled) {
    let recording = false;
    const history = createBrowserHistory(
      () => target, toolEnabled, value => { recording = value; }, () => () => {},
      (name, run) => {
        assert.equal(name, HISTORY_KEY);
        if (blocked.lock) throw new Error("locks unavailable");
        return new Promise<void>((resolve, reject) => queue.push(() => {
          if (blocked.lock) return reject(new Error("lock denied"));
          locked = true;
          try { run(); } finally { locked = false; }
          resolve();
        }));
      },
      () => 100,
    );
    return { ...history, recording: () => recording };
  }
  return {
    values, reads, writes, blocked, open, queue,
    tool(value: boolean) { enabled = value; },
    grant() {
      const next = queue.shift();
      assert.ok(next);
      next();
    },
  };
}

test("consent removal wins against pending append, cleanup, remove and clear across windows", async () => {
  const f = windows();
  const a = f.open();
  const b = f.open();
  a.refresh();
  b.refresh();
  assert.equal(f.queue.length, 0);
  const generation = b.captureGeneration()!;
  const revoke = a.setEnabled(false);
  assert.equal(a.recording(), false);
  a.refresh();
  assert.equal(a.recording(), false);
  f.values.set(HISTORY_KEY, JSON.stringify([row, null]));
  b.refresh();
  assert.deepEqual(b.getSnapshot().entries, [row]);
  const edits = [b.append(row, generation), b.remove(row), b.clear()];
  assert.equal(f.queue.length, 5);
  assert.deepEqual(f.writes, []);
  while (f.queue.length) f.grant();
  await Promise.all([revoke, ...edits]);
  assert.equal(f.values.has(HISTORY_KEY), false);
  assert.deepEqual(f.writes, ["locked"]);
  assert.equal(b.recording(), false);
});

test("cleanup rereads after append and stale edits cannot cross renewed consent", async () => {
  const f = windows();
  const a = f.open();
  const b = f.open();
  a.refresh();
  const old = a.captureGeneration()!;
  const append = a.append({ ...row, timestamp: 99 }, old);
  f.values.set(HISTORY_KEY, JSON.stringify([row, null]));
  b.refresh();
  f.grant();
  f.grant();
  await append;
  assert.deepEqual(b.getSnapshot().entries.map(entry => entry.timestamp), [100, 99]);
  const revoke = a.setEnabled(false);
  f.grant();
  await revoke;
  const enable = a.setEnabled(true);
  const stale = b.append(row, old);
  f.grant();
  f.grant();
  await Promise.all([enable, stale]);
  assert.equal(f.values.get(HISTORY_KEY), "[]");
  assert.deepEqual(f.writes, ["locked", "locked", "locked"]);
});

test("tool OFF invalidates queued edits even if enabled again before grant", async () => {
  const f = windows();
  const a = f.open();
  a.refresh();
  const pending = a.clear();
  f.tool(false);
  a.refresh();
  assert.equal(a.recording(), false);
  f.tool(true);
  a.refresh();
  f.grant();
  await pending;
  assert.deepEqual(f.writes, []);
  assert.deepEqual(a.getSnapshot().entries, [row]);
});

for (const reenable of [false, true]) {
  test(`queued consent revocation survives tool ${reenable ? "OFF/ON" : "OFF"} before grant`, async () => {
    const f = windows(JSON.stringify([row, null]));
    const b = f.open();
    b.refresh();
    assert.equal(b.recording(), true);
    const pending = [b.append(row, b.captureGeneration()!), b.clear(), b.setEnabled(false)];
    assert.equal(f.queue.length, 4);
    const before = f.reads.length;
    f.tool(false);
    b.refresh();
    if (reenable) {
      f.tool(true);
      b.refresh();
    }
    assert.equal(b.recording(), false);
    assert.equal(b.captureGeneration(), null);
    assert.equal(f.values.has(HISTORY_KEY), true);
    while (f.queue.length) f.grant();
    await Promise.all(pending);
    assert.equal(f.reads.length, before);
    assert.deepEqual(f.writes, ["locked"]);
    assert.equal(f.values.has(HISTORY_KEY), false);
    f.tool(true);
    b.refresh();
    assert.equal(b.recording(), false);
    assert.equal(b.getSnapshot().enabled, false);
  });
}

test("lock rejection after tool OFF/ON permits only the requested deletion", async () => {
  const f = windows();
  const b = f.open();
  b.refresh();
  const revoke = b.setEnabled(false);
  const before = f.reads.length;
  f.tool(false);
  b.refresh();
  f.tool(true);
  b.refresh();
  f.blocked.lock = true;
  f.grant();
  await revoke;
  assert.equal(f.reads.length, before);
  assert.deepEqual(f.writes, ["delete"]);
  assert.equal(f.values.has(HISTORY_KEY), false);
  assert.equal(b.getSnapshot().error, true);
  assert.equal(b.recording(), false);
});

for (const failFirst of [false, true]) {
  test(`unreadable preference permits revocation${failFirst ? " after a failed deletion" : ""}`, async () => {
    const f = windows();
    let unreadable = false;
    const preferences = createLocalToolPreferences({
      getItem() {
        if (unreadable) throw new Error("preference read blocked");
        return "1";
      },
      setItem() {},
    }, false);
    const a = f.open(preferences.historyAccessAllowed);
    a.refresh();
    assert.equal(a.recording(), true);
    unreadable = true;
    assert.equal(preferences.historyAccessAllowed(), false);
    const before = f.reads.length;
    if (failFirst) {
      f.blocked.deletion = true;
      const failed = a.setEnabled(false);
      f.grant();
      await failed;
      assert.deepEqual(a.getSnapshot(), { enabled: false, entries: [], error: true });
      a.refresh();
      assert.equal(a.getSnapshot().error, true);
      assert.equal(a.recording(), false);
      assert.equal(f.values.has(HISTORY_KEY), true);
      f.blocked.deletion = false;
    }
    const revoke = a.setEnabled(false);
    f.grant();
    await revoke;
    assert.equal(f.reads.length, before);
    assert.deepEqual(f.writes, ["locked"]);
    assert.equal(f.values.has(HISTORY_KEY), false);
    assert.deepEqual(a.getSnapshot(), { enabled: false, entries: [], error: false });
    assert.equal(a.recording(), false);
  });
}

test("failed deletion while hidden reports an error on return and allows retry", async () => {
  const f = windows();
  const b = f.open();
  b.refresh();
  f.blocked.deletion = true;
  const revoke = b.setEnabled(false);
  f.tool(false);
  b.refresh();
  f.grant();
  await revoke;
  f.tool(true);
  b.refresh();
  assert.equal(b.getSnapshot().error, true);
  assert.equal(b.recording(), false);
  assert.equal(f.values.has(HISTORY_KEY), true);
  f.blocked.deletion = false;
  const retry = b.setEnabled(false);
  f.grant();
  await retry;
  assert.equal(b.getSnapshot().error, false);
  assert.equal(f.values.has(HISTORY_KEY), false);
});

test("legacy generation failures surface on refresh and permit revocation", async () => {
  const f = windows();
  f.blocked.generation = true;
  const a = f.open();
  a.refresh();
  assert.equal(a.getSnapshot().error, true);
  assert.equal(a.recording(), false);
  const revoke = a.setEnabled(false);
  f.grant();
  await revoke;
  assert.equal(f.values.has(HISTORY_KEY), false);
  assert.equal(a.getSnapshot().error, false);
});

test("missing locks fail closed for writes including cleanup but allow deletion", async () => {
  const f = windows("[null]");
  f.blocked.lock = true;
  const a = f.open();
  a.refresh();
  await Promise.resolve();
  assert.equal(a.getSnapshot().error, true);
  await a.clear();
  await a.append(row, a.captureGeneration()!);
  await a.remove(row);
  assert.equal(f.values.get(HISTORY_KEY), "[null]");
  await a.setEnabled(false);
  await a.setEnabled(true);
  assert.equal(a.getSnapshot().error, true);
  assert.equal(f.values.has(HISTORY_KEY), false);
  assert.deepEqual(f.writes, ["delete"]);
});

test("a delayed peer preference event cannot let an old clear erase a new interval", async () => {
  const f = windows();
  const a = f.open();
  a.refresh();
  const pending = a.clear();
  f.values.set(HISTORY_GENERATION_KEY, "a".repeat(32));
  f.grant();
  await pending;
  assert.deepEqual(f.writes, []);
  assert.deepEqual(a.getSnapshot().entries, [row]);
});

test("queued expiry cleanup and appends skip refresh before peer OFF/ON events arrive", async () => {
  const expired = { ...row, timestamp: 100 - HISTORY_RETENTION_MS };
  const f = windows(JSON.stringify([expired, row]));
  const shared = {
    getItem: (key: string) => f.values.get(key) ?? null,
    setItem: (key: string, value: string) => { f.values.set(key, value); },
  };
  const peer = createLocalToolPreferences(shared, false);
  const local = createLocalToolPreferences(shared, false);
  assert.equal(peer.set("ui.history", true), true);
  const a = f.open(local.historyAccessAllowed);
  a.refresh();
  assert.equal(f.queue.length, 1);
  const snapshot = a.getSnapshot();
  const generation = a.captureGeneration()!;
  const pending = [a.append(row, generation)];
  assert.equal(peer.set("ui.history", false), true);
  assert.equal(peer.set("ui.history", true), true);
  assert.notEqual(f.values.get(HISTORY_GENERATION_KEY), generation);
  const latest = JSON.stringify([expired, { ...row, timestamp: 99 }]);
  f.values.set(HISTORY_KEY, latest);
  pending.push(a.append(row, generation));
  const before = f.reads.length;
  while (f.queue.length) f.grant();
  await Promise.all(pending);
  assert.equal(f.reads.slice(before).includes(HISTORY_KEY), false);
  assert.equal(a.getSnapshot(), snapshot);
  assert.equal(f.values.get(HISTORY_KEY), latest);
  assert.deepEqual(f.writes, []);
});

for (const reenable of [false, true]) {
  test(`queued clear after peer ${reenable ? "OFF/ON" : "OFF"} respects consent and never prunes`, async () => {
    const f = windows();
    const shared = {
      getItem: (key: string) => f.values.get(key) ?? null,
      setItem: (key: string, value: string) => { f.values.set(key, value); },
    };
    const peer = createLocalToolPreferences(shared, false);
    const local = createLocalToolPreferences(shared, false);
    assert.ok(peer.set("ui.history", true));
    const a = f.open(local.historyAccessAllowed);
    a.refresh();
    const original = a.getSnapshot();
    assert.deepEqual(original.entries, [row]);
    const pending = a.clear();
    assert.equal(f.queue.length, 1);
    assert.ok(peer.set("ui.history", false));
    if (reenable) assert.ok(peer.set("ui.history", true));
    const expired = { ...row, timestamp: 100 - HISTORY_RETENTION_MS };
    const latest = { ...row, timestamp: 99 };
    f.values.set(HISTORY_KEY, JSON.stringify([expired, latest]));
    const before = new Map(f.values);
    const reads = f.reads.length;
    f.grant();
    await pending;
    assert.equal(f.reads.slice(reads).includes(HISTORY_KEY), reenable);
    assert.deepEqual(a.getSnapshot(), reenable
      ? { enabled: true, entries: [latest], error: false, deleteConflict: true }
      : { enabled: false, entries: [], error: false });
    assert.equal(a.recording(), reenable);
    assert.deepEqual(original, { enabled: true, entries: [row], error: false });
    assert.deepEqual(f.values, before);
    assert.deepEqual(f.writes, []);
    assert.equal(f.queue.length, 0);
  });
}

test("queued cleanup drops invalid rows from the latest array under lock", () => {
  const f = windows("[null]");
  const a = f.open();
  a.refresh();
  a.refresh();
  assert.equal(f.queue.length, 1);
  f.values.set(HISTORY_KEY, JSON.stringify([null, row]));
  f.grant();
  assert.equal(f.values.get(HISTORY_KEY), JSON.stringify([row]));
  assert.deepEqual(f.writes, ["locked"]);
});
