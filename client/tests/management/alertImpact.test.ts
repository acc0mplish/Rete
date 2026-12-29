import assert from "node:assert/strict";
import { test } from "node:test";
import type { Option, SiteReviewQueueItem } from "../../src/components/management/contracts.ts";
import { alertImpact, type QueueAlert } from "../../src/components/management/queueChanges.ts";

const revision = "a".repeat(64);
const first = { id: "first", label: "첫 사업장" };
const second = { id: "second", label: "둘째 사업장" };
const sites: ReadonlyMap<string, Option> = new Map([[second.id, second], [first.id, first]]);

function item(siteId: string, cause: SiteReviewQueueItem["cause"], affected: number): SiteReviewQueueItem {
  return { siteId, status: "new", cause, affected, changeRevision: revision };
}

test("alert impact retains the first allowed row per site in alert order on repeated refreshes", () => {
  const delay: QueueAlert = { kind: "added", item: item(first.id, "report-delay", 2) };
  const outage: QueueAlert = { kind: "added", item: item(second.id, "collection-outage", 20) };
  const duplicate: QueueAlert = { kind: "added", item: item(first.id, "collection-outage", 90) };
  const forbidden: QueueAlert = { kind: "added", item: item("forbidden", "report-delay", 100) };
  const alerts: readonly QueueAlert[] = [forbidden, delay, duplicate, outage];
  const expected = {
    rows: [{ alert: delay, site: first }, { alert: outage, site: second }],
    totals: {
      all: { count: 2, affected: 22 },
      "report-delay": { count: 1, affected: 2 },
      "collection-outage": { count: 1, affected: 20 },
    },
  };

  const refreshed = alerts.map(alert => ({ ...alert, item: { ...alert.item } }));
  const alertsBefore = structuredClone(alerts);
  const refreshedBefore = structuredClone(refreshed);
  const sitesBefore = structuredClone(sites);

  assert.deepEqual(alertImpact(alerts, sites), expected);
  assert.deepEqual(alerts, alertsBefore);
  assert.deepEqual(refreshed, refreshedBefore);
  assert.deepEqual(sites, sitesBefore);

  assert.deepEqual(alertImpact(refreshed, sites), expected);
  assert.deepEqual(alerts, alertsBefore);
  assert.deepEqual(refreshed, refreshedBefore);
  assert.deepEqual(sites, sitesBefore);
});

test("alert impact uses the current cause when the affected count stays the same", () => {
  const previous = item(first.id, "collection-outage", 20);
  const before: QueueAlert = { kind: "added", item: previous };
  const changed: QueueAlert = {
    kind: "changed",
    item: { ...previous, cause: "report-delay" },
    previous: { cause: previous.cause, affected: previous.affected },
  };

  assert.deepEqual(alertImpact([before], sites).totals["collection-outage"], { count: 1, affected: 20 });
  assert.deepEqual(alertImpact([changed], sites), {
    rows: [{ alert: changed, site: first }],
    totals: {
      all: { count: 1, affected: 20 },
      "report-delay": { count: 1, affected: 20 },
      "collection-outage": { count: 0, affected: 0 },
    },
  });
});

test("alert impact returns zero totals when no alerts are eligible", () => {
  const forbidden: QueueAlert = { kind: "added", item: item("forbidden", "collection-outage", 20) };
  const expected = {
    rows: [],
    totals: {
      all: { count: 0, affected: 0 },
      "report-delay": { count: 0, affected: 0 },
      "collection-outage": { count: 0, affected: 0 },
    },
  };

  assert.deepEqual(alertImpact([], sites), expected);
  assert.deepEqual(alertImpact([forbidden], sites), expected);
});
