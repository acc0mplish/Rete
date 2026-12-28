import assert from "node:assert/strict";
import { test } from "node:test";
import type { GroupImpactCounts, GroupImpactPage } from "../../src/components/management/contracts.ts";
import { groupReview, type GroupReviewBucket } from "../../src/components/management/groupReview.ts";

type Item = GroupImpactPage["items"][number];

const destination = { inventory: 2, policy: 2, watches: 2 } satisfies GroupImpactCounts;
const zero = { inventory: 0, policy: 0, watches: 0 } satisfies GroupImpactCounts;

function page(items: readonly Item[], after: GroupImpactCounts = destination): GroupImpactPage {
  return { scopeRevision: "synthetic", asOf: "2026-12-28T00:00:00Z", siteId: "site-test", group: "test", after, items };
}

function item(id: string, before: GroupImpactCounts, options: Pick<Item, "changed" | "teamShares"> = { changed: true }): Item {
  return { id, editVersion: "a".repeat(64), before, ...options };
}

test("empty pages return all requested buckets in contract order", () => {
  const withoutShares = [
    { key: "inventoryDown", ids: [] }, { key: "inventoryUp", ids: [] },
    { key: "policyDown", ids: [] }, { key: "policyUp", ids: [] },
    { key: "watchesDown", ids: [] }, { key: "watchesUp", ids: [] },
    { key: "equal", ids: [] }, { key: "unchanged", ids: [] },
  ] satisfies readonly GroupReviewBucket[];
  assert.deepEqual(groupReview(page([]), false), withoutShares);
  assert.deepEqual(groupReview(page([]), true), [...withoutShares, { key: "shares", ids: [] }]);
});

test("mixed deltas keep input order and include each matching device once per bucket", () => {
  const review = page([
    item("device-z", { inventory: 3, policy: 0, watches: 2 }, { changed: true, teamShares: 4 }),
    item("device-m", { inventory: 0, policy: 3, watches: 3 }, { changed: true, teamShares: 0 }),
    item("device-a", { inventory: 3, policy: 0, watches: 0 }, { changed: true, teamShares: 1 }),
    item("device-equal", destination, { changed: true, teamShares: 2 }),
    item("device-unchanged", destination, { changed: false, teamShares: 9 }),
    item("device-missing-shares", destination),
  ]);
  const withoutShares = [
    { key: "inventoryDown", ids: ["device-z", "device-a"] },
    { key: "inventoryUp", ids: ["device-m"] },
    { key: "policyDown", ids: ["device-m"] },
    { key: "policyUp", ids: ["device-z", "device-a"] },
    { key: "watchesDown", ids: ["device-m"] },
    { key: "watchesUp", ids: ["device-a"] },
    { key: "equal", ids: ["device-equal", "device-missing-shares"] },
    { key: "unchanged", ids: ["device-unchanged"] },
  ] satisfies readonly GroupReviewBucket[];
  assert.deepEqual(groupReview(review, true), [
    ...withoutShares, { key: "shares", ids: ["device-z", "device-a", "device-equal"] },
  ]);
  assert.deepEqual(groupReview(review, false), withoutShares);
});

test("a zero destination distinguishes decreases, equal changed devices and unchanged devices", () => {
  const review = page([
    item("device-down", destination),
    item("device-equal", zero),
    item("device-unchanged", destination, { changed: false }),
  ], zero);
  assert.deepEqual(groupReview(review, false), [
    { key: "inventoryDown", ids: ["device-down"] }, { key: "inventoryUp", ids: [] },
    { key: "policyDown", ids: ["device-down"] }, { key: "policyUp", ids: [] },
    { key: "watchesDown", ids: ["device-down"] }, { key: "watchesUp", ids: [] },
    { key: "equal", ids: ["device-equal"] }, { key: "unchanged", ids: ["device-unchanged"] },
  ]);
});

test("retains all 100 devices in original order in every matching bucket", () => {
  const ids = Array.from({ length: 100 }, (_, index) => `device-${100 - index}`);
  const review = page(ids.map(id => item(id, zero, { changed: true, teamShares: 3 })));
  assert.deepEqual(groupReview(review, true), [
    { key: "inventoryDown", ids: [] }, { key: "inventoryUp", ids },
    { key: "policyDown", ids: [] }, { key: "policyUp", ids },
    { key: "watchesDown", ids: [] }, { key: "watchesUp", ids },
    { key: "equal", ids: [] }, { key: "unchanged", ids: [] },
    { key: "shares", ids },
  ]);
});
