import assert from "node:assert/strict";
import { test } from "node:test";
import type { Option, SiteReviewQueueItem } from "../../src/components/management/contracts.ts";
import { filterQueue, type QueueFilters } from "../../src/components/management/reviewQueueFilter.ts";

const all: QueueFilters = { status: "all", cause: "all" };
const options: readonly Option[] = [
  { id: "seoul-A", label: "서울 (seoul-A)" },
  { id: "seoul-B", label: "서울 (seoul-B)" },
  ...Array.from({ length: 8 }, (_, index) => ({ id: `branch-${index}`, label: `지점 ${index}` })),
  { id: "부산-11".normalize("NFD"), label: "부산 [.*]" },
];
const sites = new Map(options.map(site => [site.id, site]));
const scopedItems: readonly SiteReviewQueueItem[] = Object.freeze(options.map(({ id }, index) => Object.freeze({
  siteId: id,
  status: index === 1 ? "mine" : "new",
  cause: index === 0 ? "collection-outage" : "report-delay",
  affected: 1,
} satisfies SiteReviewQueueItem)));
const items = Object.freeze([
  ...scopedItems,
  { ...scopedItems[0], siteId: "unauthorized" },
  { ...scopedItems[10], siteId: "부산-11" },
]);

test("blank search keeps all and only scoped rows in their original order", () => {
  for (const query of [undefined, "", " \t "]) {
    const filters = query === undefined ? all : { ...all, query };
    const result = filterQueue(items, sites, filters);
    assert.deepEqual(result, scopedItems);
    assert.equal(result[10], items[10]);
  }
  assert.equal(items.length, 13);
});

test("search matches displayed labels including duplicate-name suffixes and matches IDs", () => {
  assert.deepEqual(filterQueue(items, sites, { ...all, query: "서울".normalize("NFD") }), scopedItems.slice(0, 2));
  assert.deepEqual(filterQueue(items, sites, { ...all, query: "  (SEOUL-A)  " }), [scopedItems[0]]);
  assert.deepEqual(filterQueue(items, sites, { ...all, query: "seoul-b" }), [scopedItems[1]]);
  assert.deepEqual(filterQueue(items, sites, { ...all, query: "unauthorized" }), []);
});

test("query, status and cause all have to match", () => {
  const filters: QueueFilters = { status: "mine", cause: "report-delay", query: "서울" };
  assert.deepEqual(filterQueue(items, sites, filters), [scopedItems[1]]);
  assert.deepEqual(filterQueue(items, sites, { ...filters, status: "new" }), []);
  assert.deepEqual(filterQueue(items, sites, { ...filters, cause: "collection-outage" }), []);
  assert.deepEqual(filterQueue(items, sites, { ...filters, query: "부산" }), []);
});

test("search reaches the eleventh row and preserves its exact ID after NFC comparison", () => {
  const result = filterQueue(items, sites, { ...all, query: "부산-11" });
  assert.deepEqual(result, [scopedItems[10]]);
  assert.equal(result[0]?.siteId, "부산-11".normalize("NFD"));
  assert.deepEqual(filterQueue(items, sites, { ...all, query: "[.*]" }), result);
});
