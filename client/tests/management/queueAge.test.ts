import assert from "node:assert/strict";
import { test } from "node:test";
import type { SiteReviewQueueItem, SiteReviewQueuePage } from "../../src/components/management/contracts.ts";
import { observeQueue } from "../../src/components/management/queueAge.ts";

const start = Date.parse("2026-12-28T00:00:00.000Z");
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const revision = "a".repeat(64);

function item(siteId: string, overrides: Partial<SiteReviewQueueItem> = {}): SiteReviewQueueItem {
  return Object.freeze({
    siteId, status: "new", cause: "collection-outage", affected: 2, changeRevision: revision, ...overrides,
  });
}

function page(seconds: number, items: SiteReviewQueueItem[], scopeRevision = "scope"): SiteReviewQueuePage {
  return Object.freeze({ scopeRevision, asOf: at(seconds), items: Object.freeze(items) });
}

test("only observes new sites with valid change revisions", () => {
  const valid = item("valid");
  const observation = observeQueue(null, page(0, [
    item("missing", { changeRevision: undefined }),
    item("uppercase", { changeRevision: revision.toUpperCase() }),
    item("short", { changeRevision: revision.slice(1) }),
    item("non-hex", { changeRevision: "z".repeat(64) }),
    ...(["unclaimed", "mine", "other"] as const).map(status => item(status, { status })),
    valid,
  ]));
  assert.deepEqual(observation, {
    scopeRevision: "scope", asOf: at(0), rows: [{ item: valid, since: at(0), minutes: 0 }],
  });
});

test("floors elapsed server time at the 15- and 60-minute boundaries across continuous observations", () => {
  const site = item("site");
  let observation = observeQueue(null, page(0, [site]));
  const checkpoints = new Map([[899.999, 14], [900, 15], [3599.999, 59], [3600, 60]]);
  for (const seconds of [...checkpoints.keys(), ...Array.from({ length: 19 }, (_, i) => (i + 1) * 180)]
    .sort((a, b) => a - b)) {
    observation = observeQueue(observation, page(seconds, [site]));
    assert.equal(observation.rows[0].since, at(0));
    assert.equal(observation.rows[0].minutes, checkpoints.get(seconds) ?? seconds / 60);
  }
});

test("resets all ages on scope change, time reversal, or a gap over 180 seconds", () => {
  const site = item("site");
  const previous = observeQueue(null, page(10, [site]));
  assert.equal(observeQueue(previous, page(190, [site])).rows[0].minutes, 3);
  for (const current of [page(190.001, [site]), page(9, [site]), page(11, [site], "other")]) {
    assert.deepEqual(observeQueue(previous, current).rows, [{ item: site, since: current.asOf, minutes: 0 }]);
  }
});

test("restarts missing, processed and changed sites while preserving unaffected age", () => {
  const stable = item("stable");
  const changed = [
    item("revision", { changeRevision: "b".repeat(64) }),
    item("cause", { cause: "report-delay" }),
    item("affected", { affected: 3 }),
  ];
  const previous = observeQueue(null, page(0, [
    stable, item("missing"), item("processed"), ...changed.map(({ siteId }) => item(siteId)),
  ]));
  const middle = observeQueue(previous, page(60, [stable, item("processed", { status: "mine" }), ...changed]));
  const next = observeQueue(middle, page(120, [item("missing"), item("processed"), ...changed, stable]));
  assert.deepEqual(next.rows.map(({ item: { siteId }, since }) => [siteId, since]), [
    ["stable", at(0)], ["revision", at(60)], ["cause", at(60)], ["affected", at(60)],
    ["missing", at(120)], ["processed", at(120)],
  ]);
});

test("sorts by observation start, retains current order for ties, and does not mutate either input", () => {
  const first = item("first");
  const second = item("second");
  const third = item("third");
  const newest = item("newest");
  const observation = observeQueue(observeQueue(null, page(0, [first])), page(10, [first, second, third]));
  const previous = Object.freeze({
    ...observation,
    rows: Object.freeze(observation.rows.map(row => Object.freeze(row))),
  });
  const current = page(20, [newest, third, first, second]);
  assert.deepEqual(observeQueue(previous, current).rows, [
    { item: first, since: at(0), minutes: 0 },
    { item: third, since: at(10), minutes: 0 },
    { item: second, since: at(10), minutes: 0 },
    { item: newest, since: at(20), minutes: 0 },
  ]);
  assert.deepEqual(previous.rows.map(row => row.item), [first, second, third]);
  assert.deepEqual(current.items, [newest, third, first, second]);
});

test("shared ages use server starts and omit processed sites", () => {
  const review = item("review", { escalation: { since: at(2700), level: "review" } });
  const priority = item("priority", { escalation: { since: at(0), level: "priority" } });
  const processed = item("processed", { status: "mine", escalation: null });
  const observation = observeQueue(null, page(3600, [review, processed, priority]), true);
  assert.deepEqual(observation?.rows, [
    { item: priority, since: at(0), minutes: 60 },
    { item: review, since: at(2700), minutes: 15 },
  ]);
});

test("switching between local and shared starts isolates age history in both directions", () => {
  const site = item("site");
  const local = observeQueue(null, page(3540, [site]));
  const sharedSite = item("site", { escalation: { since: at(0), level: "priority" } });
  const shared = observeQueue(local, page(3600, [sharedSite]), true);
  assert.equal(shared?.rows[0].since, at(0));
  assert.equal(shared?.rows[0].minutes, 60);

  const restarted = observeQueue(shared, page(3660, [site]));
  assert.deepEqual(restarted.rows, [{ item: site, since: at(3660), minutes: 0 }]);
  assert.equal(observeQueue(restarted, page(3720, [site])).rows[0].minutes, 1);
});

test("missing shared fields suppress the whole age observation", () => {
  const shared = item("shared", { escalation: { since: at(0), level: "priority" } });
  const previous = observeQueue(null, page(3600, [shared]), true);
  assert.ok(previous);
  for (const missing of [item("missing"), item("processed", { status: "mine" })]) {
    assert.equal(observeQueue(previous, page(3660, [shared, missing]), true), null);
  }
});
