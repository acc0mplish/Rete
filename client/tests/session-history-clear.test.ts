import assert from "node:assert/strict";
import { test } from "node:test";
import { createHistoryStorage } from "../src/lib/session-history-storage.ts";
import { HISTORY_RETENTION_MS, historyExpiryDelay, type HistoryEntry } from "../src/lib/session-history.ts";

const now = HISTORY_RETENTION_MS * 2;
const row: HistoryEntry = { timestamp: now, type: "desktop", durationSeconds: 12, status: "ended" };
const older = { ...row, timestamp: now - HISTORY_RETENTION_MS + 10 };
const previous = { enabled: true, entries: [row, older] };

function fixture(initial: string | null = JSON.stringify(previous.entries)) {
  let raw = initial;
  let blocked = false;
  const storage = {
    getItem() {
      if (blocked) throw new Error("read unavailable");
      return raw;
    },
    setItem(_key: string, value: string) {
      raw = value;
      blocked = true;
    },
    removeItem() {
      raw = null;
      blocked = true;
    },
  };
  return {
    history: createHistoryStorage(() => storage, () => now),
    persisted: () => raw,
    blockReads: () => { blocked = true; },
  };
}

test("opt-out stays disabled through post-write and repeated read errors", () => {
  const { history, persisted } = fixture();
  const result = history.refresh(previous, () => { history.setEnabled(false); });
  assert.equal(persisted(), null);
  assert.deepEqual(result, { enabled: false, entries: [], error: true });
  assert.deepEqual(history.refresh(result), result);
});

test("clear keeps consent and no rows on post-write read error", () => {
  const { history, persisted } = fixture();
  const result = history.refresh(previous, () => history.clear());
  assert.equal(persisted(), "[]");
  assert.deepEqual(result, { enabled: true, entries: [], error: true });
  assert.equal(historyExpiryDelay(result.entries, now), undefined);
});

test("remove retains exactly the persisted survivors and their expiry on read error", () => {
  const { history, persisted } = fixture(JSON.stringify([row, row, older]));
  const result = history.refresh({ enabled: true, entries: [row, row] }, () => history.remove(row));
  assert.equal(persisted(), JSON.stringify([row, older]));
  assert.deepEqual(result, { enabled: true, entries: [row, older], error: true });
  assert.equal(historyExpiryDelay(result.entries, now), 10);
});

for (const action of ["remove", "clear", "append"] as const) {
  test(`${action} respects an already disabled store if the next read fails`, () => {
    const { history, persisted, blockReads } = fixture(null);
    const result = history.refresh(previous, () => {
      history[action](row);
      blockReads();
    });
    assert.equal(persisted(), null);
    assert.deepEqual(result, { enabled: false, entries: [], error: true });
  });
}
