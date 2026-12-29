import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCodeSummary } from "../../src/components/management/codeSummaryFilter.ts";
import type { EnrollmentCodeSummary } from "../../src/components/management/contracts.ts";

const items = Object.freeze([
  Object.freeze({ id: "device-1", siteId: "site-1", state: "consumed" }),
  Object.freeze({ id: "device-2", siteId: "site-1", state: "elapsed" }),
  Object.freeze({ id: "device-3", siteId: "site-1", state: "inactive" }),
  Object.freeze({ id: "device-4", siteId: "site-1", state: "consumed" }),
] satisfies EnrollmentCodeSummary["items"]);

const counts = {
  all: 4,
  none: 0,
  pending: 0,
  consumed: 2,
  elapsed: 1,
  inactive: 1,
  unavailable: 0,
};

test("counts repeated states and keeps rows in input order", () => {
  assert.deepEqual(filterCodeSummary(items, "all"), { counts, rows: items });
  assert.deepEqual(filterCodeSummary(items, "consumed"), {
    counts,
    rows: [items[0], items[3]],
  });
});

test("keeps unconfirmed use separate from confirmed use", () => {
  assert.deepEqual(filterCodeSummary(items, "elapsed"), { counts, rows: [items[1]] });
  assert.deepEqual(filterCodeSummary(items, "inactive"), { counts, rows: [items[2]] });
});

test("returns no rows for an absent state and retains every count", () => {
  assert.deepEqual(filterCodeSummary(items, "unavailable"), { counts, rows: [] });
});

test("returns all seven zero counts for empty input", () => {
  assert.deepEqual(filterCodeSummary([], "all"), {
    counts: {
      all: 0,
      none: 0,
      pending: 0,
      consumed: 0,
      elapsed: 0,
      inactive: 0,
      unavailable: 0,
    },
    rows: [],
  });
});
