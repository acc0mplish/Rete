import assert from "node:assert/strict";
import test from "node:test";
import type { ServiceAuditSummaryItem } from "../../src/components/management/contracts.ts";
import { serviceAuditMetrics, type AuditFilter } from "../../src/components/management/serviceAuditMetrics.ts";

function row(
  action: ServiceAuditSummaryItem["action"],
  counts: Partial<Pick<ServiceAuditSummaryItem, "ok" | "denied" | "invalidQuery" | "cursorExpired">> = {},
): ServiceAuditSummaryItem {
  return Object.freeze({
    action, ok: 0, denied: 0, invalidQuery: 0, cursorExpired: 0,
    returnedCount: 500, lastAt: null, ...counts,
  });
}

const policy = row("policy-evidence:read", { ok: 2, cursorExpired: 7 });
const reports = row("report-watches:read");
const inventory = row("inventory:read", { ok: 3, denied: 11, invalidQuery: 13 });
const items = Object.freeze([policy, reports, inventory]);

function assertMetrics(
  result: ReturnType<typeof serviceAuditMetrics>,
  rows: readonly ServiceAuditSummaryItem[],
  counts: readonly [bigint, bigint, bigint, bigint],
  exactBigInt = false,
) {
  assert.deepEqual(result.rows, rows);
  const actual = [result.total, result.ok, result.errors, result.matched];
  for (const [index, count] of actual.entries()) {
    const expected = counts[index];
    assert.ok(count === expected || (!exactBigInt && count === Number(expected)),
      `expected ${["total", "ok", "errors", "matched"][index]} to be ${expected}, got ${count} (${typeof count})`);
  }
}

const filters = [
  ["all", items, 36n],
  ["ok", [policy, inventory], 5n],
  ["errors", [policy, inventory], 31n],
  ["denied", [inventory], 11n],
  ["invalidQuery", [inventory], 13n],
  ["cursorExpired", [policy], 7n],
] as const satisfies readonly (readonly [AuditFilter, readonly ServiceAuditSummaryItem[], bigint])[];

for (const [filter, rows, matched] of filters) {
  test(`audit result filter ${filter} preserves row order and action-scope totals`, () => {
    assertMetrics(serviceAuditMetrics(items, "all", filter), rows, [36n, 5n, 31n, matched]);
  });
}

test("audit action and result filters intersect without changing action totals", () => {
  assertMetrics(serviceAuditMetrics(items, inventory.action, "all"), [inventory], [27n, 3n, 24n, 27n]);
  assertMetrics(serviceAuditMetrics(items, inventory.action, "denied"), [inventory], [27n, 3n, 24n, 11n]);
  assertMetrics(serviceAuditMetrics(items, inventory.action, "cursorExpired"), [], [27n, 3n, 24n, 0n]);
  assertMetrics(serviceAuditMetrics(items, reports.action, "all"), [], [0n, 0n, 0n, 0n]);
});

test("audit distinguishes no requests, zero successes, and zero errors", () => {
  const emptyRows = Object.freeze([row(policy.action), reports, row(inventory.action)]);
  for (const [filter] of filters) {
    assertMetrics(serviceAuditMetrics([], "all", filter), [], [0n, 0n, 0n, 0n]);
    assertMetrics(serviceAuditMetrics(emptyRows, "all", filter),
      filter === "all" ? emptyRows : [], [0n, 0n, 0n, 0n]);
  }

  const deniedOnly = row(policy.action, { denied: 4 });
  const okOnly = row(inventory.action, { ok: 6 });
  const active = [deniedOnly, okOnly];
  assertMetrics(serviceAuditMetrics(active, deniedOnly.action, "ok"), [], [4n, 0n, 4n, 0n]);
  assertMetrics(serviceAuditMetrics(active, okOnly.action, "errors"), [], [6n, 6n, 0n, 0n]);
});

test("audit counts remain exact above the safe integer range", () => {
  const large = Number.MAX_SAFE_INTEGER;
  const saturated = row(policy.action, { ok: large, denied: large, invalidQuery: large, cursorExpired: large });
  const extra = row(inventory.action, { ok: 2, denied: 2, invalidQuery: 2, cursorExpired: 2 });
  const perResult = 9_007_199_254_740_993n;
  const total = 4n * perResult;
  const errors = 3n * perResult;
  for (const [filter] of filters) {
    const matched = filter === "all" ? total : filter === "errors" ? errors : perResult;
    assertMetrics(serviceAuditMetrics([saturated, extra], "all", filter),
      [saturated, extra], [total, perResult, errors, matched], true);
  }
});

test("audit metrics leave the input array and its rows intact", () => {
  const before = items.map(item => ({ ...item }));
  for (const [filter] of filters) {
    serviceAuditMetrics(items, "all", filter);
    serviceAuditMetrics(items, inventory.action, filter);
  }
  assert.deepEqual(items, before);
});
