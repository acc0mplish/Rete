import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HISTORY_LIMIT, HISTORY_RETENTION_MS, historyExpiryDelay, historyMatches, observeSessionHistory,
  type HistoryEntry, type HistoryPhase,
} from "../src/lib/session-history.ts";
import { createHistoryStorage, HISTORY_KEY } from "../src/lib/session-history-storage.ts";

const now = HISTORY_RETENTION_MS * 2;
const entry: HistoryEntry = { timestamp: now, type: "desktop", durationSeconds: 12, status: "ended" };

function fixture() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  let time = now;
  const reopen = () => createHistoryStorage(() => storage, () => time);
  return { storage, reopen, advance: (ms: number) => { time += ms; } };
}

test("recording requires opt-in and storage contains only aggregate fields", () => {
  const { reopen, storage } = fixture();
  const history = reopen();
  const enriched = { ...entry, id: "id", name: "name", address: "address", text: "text", label: "label" };
  history.append(enriched);
  assert.equal(storage.getItem(HISTORY_KEY), null);
  history.setEnabled(true);
  history.append(enriched);
  assert.deepEqual(JSON.parse(storage.getItem(HISTORY_KEY)!), [entry]);
  assert.deepEqual(reopen().load(), { enabled: true, entries: [entry] });
  history.setEnabled(false);
  assert.equal(storage.getItem(HISTORY_KEY), null);
  assert.deepEqual(reopen().load(), { enabled: false, entries: [] });
});

test("reopening prunes expired or invalid records and caps storage", () => {
  const { reopen, storage, advance } = fixture();
  const rows = Array.from({ length: HISTORY_LIMIT + 1 }, (_, i) => ({ ...entry, timestamp: now - i }));
  storage.setItem(HISTORY_KEY, JSON.stringify([
    ...rows, { ...entry, timestamp: now + 1 }, { ...entry, type: "free text" },
    { ...entry, durationSeconds: -1 }, { ...entry, status: "free text" }, null,
  ]));
  assert.deepEqual(reopen().load().entries, rows.slice(0, HISTORY_LIMIT));
  assert.equal(JSON.parse(storage.getItem(HISTORY_KEY)!).length, HISTORY_LIMIT);
  advance(HISTORY_RETENTION_MS - 1);
  assert.deepEqual(reopen().load().entries, [entry]);
  advance(1);
  assert.deepEqual(reopen().load().entries, []);
  assert.equal(storage.getItem(HISTORY_KEY), "[]");
});

test("one deletion removes one duplicate and clear survives reopening", () => {
  const { reopen } = fixture();
  const history = reopen();
  history.setEnabled(true);
  history.append(entry);
  history.append(entry);
  history.remove(entry);
  assert.deepEqual(reopen().load(), { enabled: true, entries: [entry] });
  history.clear();
  assert.deepEqual(reopen().load(), { enabled: true, entries: [] });
});

test("storage errors reach the caller without simulating a persisted update", () => {
  const { reopen, storage } = fixture();
  const history = reopen();
  history.setEnabled(true);
  const blocked = createHistoryStorage(() => ({
    ...storage,
    setItem: () => { throw new Error("quota"); },
    removeItem: () => { throw new Error("denied"); },
  }), () => now);
  assert.throws(() => blocked.append(entry), /quota/);
  assert.throws(() => blocked.setEnabled(false), /denied/);
  assert.deepEqual(reopen().load(), { enabled: true, entries: [] });
  assert.throws(() => createHistoryStorage(() => { throw new Error("unavailable"); }).load(), /unavailable/);
});

test("failed cleanup on first read keeps valid rows and retries at their expiry", () => {
  const { storage, reopen, advance } = fixture();
  const expired = { ...entry, timestamp: now - HISTORY_RETENTION_MS };
  const live = { ...expired, timestamp: expired.timestamp + 10 };
  const raw = JSON.stringify([live, expired]);
  storage.setItem(HISTORY_KEY, raw);
  const write = storage.setItem;
  storage.setItem = () => { throw new Error("quota"); };
  const history = reopen();
  const snapshot = history.refresh({ enabled: false, entries: [] });
  assert.deepEqual(snapshot, { enabled: true, entries: [live], error: true });
  assert.equal(storage.getItem(HISTORY_KEY), raw);
  assert.equal(historyExpiryDelay(snapshot.entries, now), 10);
  storage.setItem = write;
  advance(10);
  assert.deepEqual(history.refresh(snapshot), { enabled: true, entries: [], error: false });
  assert.equal(storage.getItem(HISTORY_KEY), "[]");
});

test("failed mutation and repeated read failures expire memory without polling an empty list", () => {
  const { storage, reopen, advance } = fixture();
  const first = { ...entry, timestamp: now - HISTORY_RETENTION_MS + 5 };
  const last = { ...first, timestamp: first.timestamp + 7 };
  storage.setItem(HISTORY_KEY, JSON.stringify([last, first]));
  const history = reopen();
  const initial = history.load();
  storage.setItem = () => { throw new Error("quota"); };
  const failed = history.refresh(initial, () => history.append(entry));
  assert.deepEqual(failed, { ...initial, error: true });
  assert.equal(historyExpiryDelay(failed.entries, now), 5);
  storage.getItem = () => { throw new Error("unavailable"); };
  advance(5);
  const remaining = history.refresh(failed);
  assert.deepEqual(remaining, { enabled: true, entries: [last], error: true });
  assert.equal(historyExpiryDelay(remaining.entries, now + 5), 7);
  advance(7);
  const empty = history.refresh(remaining);
  assert.deepEqual(empty, { enabled: true, entries: [], error: true });
  assert.equal(historyExpiryDelay(empty.entries, now + 12), undefined);
});

test("expiry timers stay positive and fit the browser timeout range", () => {
  assert.equal(historyExpiryDelay([entry], now), 2 ** 31 - 1);
  assert.equal(historyExpiryDelay([entry], now + HISTORY_RETENTION_MS), 1);
});

test("search normalizes Hangul and matches localized terms across fields", () => {
  assert.equal(historyMatches(["2026. 12. 29.", "원격 데스크톱", "중단"], "  원격  중단 "), true);
  assert.equal(historyMatches(["Remote desktop", "Ended"], "DESKTOP ended"), true);
  assert.equal(historyMatches(["터미널", "종료"], "중단"), false);
});

test("live observation ignores unstarted sessions and records one completion across remounts", () => {
  const notifications = new Set<() => void>();
  const listeners = new Set<() => void>();
  const session: { phase: HistoryPhase } = { phase: "pending" };
  const completed: HistoryEntry[] = [];
  let sessions = [session];
  let elapsed = 0;
  const setRecording = observeSessionHistory(
    { get: () => sessions, subscribe: (fn) => { notifications.add(fn); return () => notifications.delete(fn); } },
    (current) => ({ type: "terminal", phase: current.phase }),
    (_, fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    (row) => completed.push(row),
    { wall: () => now, elapsed: () => elapsed },
  );
  const update = (phase: HistoryPhase) => {
    session.phase = phase;
    listeners.forEach((listener) => listener());
  };
  const sync = () => notifications.forEach((notify) => notify());

  update("active");
  update("ended");
  assert.deepEqual(completed, []);
  setRecording(true);
  assert.equal(listeners.size, 1);
  update("interrupted");
  assert.deepEqual(completed, []);
  update("active");
  elapsed = 2500;
  update("pending");
  setRecording(true);
  sync();
  assert.equal(listeners.size, 1);
  update("active");
  elapsed = 4500;
  update("interrupted");
  update("interrupted");
  sessions = [];
  sync();
  assert.deepEqual(completed, [{ timestamp: now, type: "terminal", durationSeconds: 4, status: "interrupted" }]);
  assert.equal(listeners.size, 0);

  sessions = [session];
  sync();
  update("active");
  setRecording(false);
  update("ended");
  assert.equal(completed.length, 1);
  assert.equal(listeners.size, 0);
});
