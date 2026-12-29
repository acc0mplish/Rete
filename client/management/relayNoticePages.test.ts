import assert from "node:assert/strict";
import { test } from "node:test";
import type { RelayNoticePage } from "../src/components/management/relayNoticeTypes.ts";
import {
  recordRelayNoticePage, type RelayNoticeVisits, validRelayNoticePage, validRelayNoticeTransition,
} from "./relayNoticeValidation.ts";

const asOf = "2026-12-29T12:00:00.000Z";

function page(offset: number, affected: number, unread: number, localUnread: number): RelayNoticePage {
  return {
    pool: 9, revision: "af".repeat(32), scopeRevision: "scope", asOf, offset, affected, unread,
    items: Array.from({ length: Math.min(20, affected - offset) }, (_, index) => ({
      id: `pc${String(offset + index).padStart(3, "0")}`,
      siteId: "site-1", generation: 1, state: "failed", lastFailureAt: asOf,
      acknowledged: index >= localUnread,
    })),
  };
}

function withId(data: RelayNoticePage, index: number, id: string): RelayNoticePage {
  return { ...data, items: data.items.map((item, i) => i === index ? { ...item, id } : item) };
}

function checkBoth(left: RelayNoticePage, right: RelayNoticePage, expected: boolean) {
  for (const data of [left, right]) {
    const { pool, revision, offset } = data;
    assert.ok(validRelayNoticePage(data, { pool, revision, offset }));
  }
  assert.equal(validRelayNoticeTransition(left, right), expected, "forward");
  assert.equal(validRelayNoticeTransition(right, left), expected, "backward");
}

test("offset 20 must not repeat pc1 or descend across the page boundary", () => {
  const left = withId(page(0, 21, 2, 1), 19, "pc1");
  const right = page(20, 21, 2, 1);
  checkBoth(left, withId(right, 0, "pc1"), false);
  checkBoth(left, withId(right, 0, "pc000"), false);
  checkBoth(left, withId(right, 0, "pc10"), true);
});

test("adjacent pages use ASCII ordering in both directions", () => {
  const left = page(0, 21, 0, 0);
  const right = page(20, 21, 0, 0);
  checkBoth(withId(left, 19, "pcZ"), withId(right, 0, "pca"), true);
  checkBoth(withId(left, 19, "pca"), withId(right, 0, "pcZ"), false);
});

test("opening a fresh first page or changing targets starts independent validation", () => {
  const first = page(0, 21, 0, 0);
  const tail = withId(page(20, 21, 0, 0), 0, "pc000");
  assert.equal(validRelayNoticeTransition(null, first), true);
  assert.equal(validRelayNoticeTransition(tail, { ...first, pool: 10 }), true);
  assert.equal(validRelayNoticeTransition(tail, { ...first, revision: "bc".repeat(32) }), true);
  assert.equal(validRelayNoticeTransition(tail, first), false);
});

test("two pages covering all devices require the exact unread total", () => {
  const tail = page(20, 21, 2, 1);
  checkBoth(page(0, 21, 2, 1), tail, true);
  checkBoth(page(0, 21, 2, 2), tail, false);
  checkBoth(page(0, 21, 2, 1), page(20, 21, 2, 0), false);
});

test("partial pages leave a feasible unread count for unseen devices", () => {
  const middle = page(20, 41, 10, 5);
  checkBoth(page(0, 41, 10, 5), middle, true);
  checkBoth(page(0, 41, 10, 4), middle, true);
  checkBoth(page(0, 41, 10, 3), middle, false);
  checkBoth(page(0, 41, 10, 6), middle, false);
  checkBoth(page(20, 41, 10, 10), page(40, 41, 10, 1), false);
});

function visit(visits: RelayNoticeVisits, data: RelayNoticePage, expected = true) {
  const { pool, revision, offset } = data;
  assert.ok(validRelayNoticePage(data, { pool, revision, offset }));
  assert.equal(recordRelayNoticePage(visits, data), expected, `pool ${pool}, offset ${offset}`);
}

test("41 devices with 10 unread reject 5/5/1 and 4/5/0 in either direction", () => {
  for (const [first, tail] of [[5, 1], [4, 0]]) {
    const pages = [page(0, 41, 10, first), page(20, 41, 10, 5), page(40, 41, 10, tail)];
    for (const [a, b, c] of [pages, [...pages].reverse()]) {
      const visits: RelayNoticeVisits = new Map();
      visit(visits, a);
      visit(visits, b);
      visit(visits, c, false);
    }
  }
});

test("revisits count each offset once and preserve history across targets until reload", () => {
  const visits: RelayNoticeVisits = new Map();
  const first = page(0, 41, 10, 5);
  const middle = page(20, 41, 10, 5);
  const tail = page(40, 41, 10, 0);
  for (const data of [first, middle, first, middle, tail, middle, first]) visit(visits, data);
  const changed = page(0, 41, 10, 4);
  visit(visits, { ...changed, pool: 10 });
  visit(visits, { ...changed, revision: "bc".repeat(32) });
  visit(visits, changed, false);
  visits.clear();
  visit(visits, changed);
});

test("repeated offsets reject interior ID changes and swapped acknowledgement flags", () => {
  const first = page(0, 41, 10, 5);
  const swapped = first.items.map((item, index) =>
    index === 4 || index === 5 ? { ...item, acknowledged: !item.acknowledged } : item);
  for (const changed of [withId(first, 3, "pc003a"), { ...first, items: swapped }]) {
    const visits: RelayNoticeVisits = new Map();
    visit(visits, first);
    visit(visits, page(20, 41, 10, 5));
    visit(visits, changed, false);
  }
});

test("nonadjacent visits enforce strict ASCII order in both directions", () => {
  const first = withId(page(0, 41, 10, 5), 19, "pcZ");
  const tail = page(40, 41, 10, 1);
  checkBoth(first, withId(tail, 0, "pcZ"), false);
  checkBoth(first, withId(tail, 0, "pcA"), false);
  checkBoth(first, withId(tail, 0, "pca"), true);
});
