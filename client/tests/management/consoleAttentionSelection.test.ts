import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "../../management/inventory.ts";
import { ATTENTION_UNAVAILABLE, collectSelection } from "../../src/components/management/querySelection.ts";
import type { AttentionReason, ClientFilters, ClientPage, DeviceRow } from "../../src/components/management/contracts.ts";

const asOf = "2026-01-02T03:04:05.000Z";
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null, attention: "only",
  sort: { by: "name", direction: "asc" },
};

function attentionRow(
  id: string, reasons: readonly AttentionReason[] = ["disk-low"], editVersion = `ev-${id}`,
): DeviceRow {
  return {
    id, name: id, alias: null, editVersion,
    site: { id: "site-1", label: "HQ" },
    group: null, owner: null, tags: [], os: "linux", version: "1.0",
    lastReportAt: asOf, reportState: "normal", attentionReasons: reasons,
  };
}

function page(
  selectionCursor: string, items: readonly DeviceRow[], total = items.length,
  overrides: Partial<ClientPage> = {},
): ClientPage {
  return {
    scopeRevision: request.scopeRevision, asOf, selectionCursor, planned: 0, collection: [],
    counts: { normal: total, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    total, items, nextCursor: null, attentionTotal: total, attentionUnknown: 0, ...overrides,
  };
}

test("attention-only selection rejects A->B candidate swaps even when total is unchanged", async t => {
  const origin = page("snap-a", [attentionRow("a")]);
  let payload = page("snap-b", [attentionRow("b")]);
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  assert.deepEqual(await collectSelection(inventory, filters, request, origin), ATTENTION_UNAVAILABLE);

  // Even a server that reuses the snapshot cursor must not merge rows when A is replaced by B.
  payload = page("snap-a", [attentionRow("b")]);
  assert.deepEqual(await collectSelection(inventory, filters, request, origin), ATTENTION_UNAVAILABLE);
});

test("attention-only validation rejects empty or invalid attentionReasons on rows", async t => {
  let payload: unknown = page("snap-a", [attentionRow("a", [])]);
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const query = { ...filters, cursor: null, limit: 25 };

  assert.deepEqual(await inventory.listClients(query, request), ATTENTION_UNAVAILABLE);

  const emptyOrigin = page("snap-a", [attentionRow("a", [])]);
  assert.deepEqual(await collectSelection(inventory, filters, request, emptyOrigin), ATTENTION_UNAVAILABLE);

  payload = page("snap-a", [attentionRow("a", ["unknown" as AttentionReason])]);
  assert.deepEqual(await inventory.listClients(query, request), ATTENTION_UNAVAILABLE);

  payload = page("snap-a", [attentionRow("a", [])]);
  const validOrigin = page("snap-a", [attentionRow("a")]);
  assert.deepEqual(await collectSelection(inventory, filters, request, validOrigin), ATTENTION_UNAVAILABLE);
});
