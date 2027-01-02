import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "../../management/inventory.ts";
import {
  ATTENTION_MODES, ATTENTION_REASON_LABELS, ATTENTION_REASONS, clientQuery,
} from "../../src/components/management/contracts.ts";
import type { ClientFilters, ClientQuery } from "../../src/components/management/contracts.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};
const query: ClientQuery = { ...filters, cursor: null, limit: 25 };
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("clientQuery serializes optional attention without changing legacy queries", () => {
  assert.equal(Object.hasOwn(clientQuery(filters, null, 50), "attention"), false);
  assert.equal(Object.hasOwn(clientQuery({ ...filters, attention: null }, null, 50), "attention"), false);
  for (const attention of ATTENTION_MODES) {
    assert.equal(clientQuery({ ...filters, attention }, null, 50).attention, attention);
  }
  for (const reason of ATTENTION_REASONS) {
    assert.ok(ATTENTION_REASON_LABELS[reason].ko.length > 0);
    assert.ok(ATTENTION_REASON_LABELS[reason].en.length > 0);
  }
});

test("live client lists serialize attention and reject invalid attention modes before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) =>
    Response.json({ scopeRevision: request.scopeRevision }));
  for (const attention of ["only", "summary", null] as const) {
    assert.deepEqual(await inventory.listClients({ ...query, attention }, request),
      { ok: true, data: { scopeRevision: request.scopeRevision } });
  }
  assert.deepEqual(await inventory.listClients(query, request),
    { ok: true, data: { scopeRevision: request.scopeRevision } });
  assert.deepEqual(fetch.mock.calls.map(call =>
    new URL(call.arguments[0], "https://console.localhost").searchParams.get("attention")),
  ["only", "summary", null, null]);

  const before = fetch.mock.calls.length;
  const invalid = { ...query, attention: "everything" } as unknown as ClientQuery;
  assert.deepEqual(await inventory.listClients(invalid, request),
    { ok: false, error: { status: 400, code: "invalid-query" } });
  assert.equal(fetch.mock.calls.length, before);
});

test("live client lists validate attention metadata and preserve legacy pages", async t => {
  const onlyPage = {
    scopeRevision: request.scopeRevision,
    attentionTotal: 2,
    attentionUnknown: 2,
    selectionCursor: "sel-1",
    planned: 0,
    asOf: "2026-01-02T00:00:00.000Z",
    total: 2,
    items: [
      { id: "pc1", attentionReasons: ["version-below", "disk-low"] },
      { id: "pc2", attentionReasons: ["disk-low"] },
    ],
  };
  const summaryPage = {
    scopeRevision: request.scopeRevision,
    attentionTotal: 1,
    attentionUnknown: 2,
    planned: 0,
    asOf: "2026-01-02T00:00:00.000Z",
    total: 3,
    items: [
      { id: "pc1", attentionReasons: ["version-below", "disk-low"] },
      { id: "pc2", attentionReasons: [] },
    ],
  };
  let payload: unknown = summaryPage;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  assert.deepEqual(await inventory.listClients({ ...query, attention: "summary" }, request),
    { ok: true, data: summaryPage });
  payload = onlyPage;
  assert.deepEqual(await inventory.listClients({ ...query, attention: "only" }, request),
    { ok: true, data: onlyPage });

  for (const change of [
    { attentionUnknown: undefined }, { attentionTotal: undefined },
    { attentionTotal: -1 }, { attentionTotal: 1.5 }, { attentionTotal: "1" },
    { attentionTotal: Number.MAX_SAFE_INTEGER + 1 },
    { attentionUnknown: -1 }, { attentionUnknown: "0" },
    { items: [{ id: "pc1" }] }, { items: [{ id: "pc1", attentionReasons: "version-below" }] },
    { items: [{ id: "pc1", attentionReasons: ["unknown"] }] },
    { items: [{ id: "pc1", attentionReasons: [] }] },
    { items: [{ id: "pc1", attentionReasons: ["version-below"] }, { id: "pc2", attentionReasons: ["disk-low"] }], total: 1 },
  ]) {
    payload = { ...onlyPage, ...change };
    assert.deepEqual(await inventory.listClients({ ...query, attention: "only" }, request), unavailable,
      JSON.stringify(change));
  }
  payload = { scopeRevision: request.scopeRevision, items: [{ id: "pc1", attentionReasons: ["disk-low"] }] };
  assert.deepEqual(await inventory.listClients({ ...query, attention: "summary" }, request), unavailable);

  for (const field of ["selectionCursor", "planned", "asOf"]) {
    const missing: Record<string, unknown> = { ...onlyPage };
    delete missing[field];
    payload = missing;
    assert.deepEqual(await inventory.listClients({ ...query, attention: "only" }, request), unavailable,
      `missing ${field}`);
  }
  payload = { ...summaryPage, selectionCursor: "sel-1" };
  assert.deepEqual(await inventory.listClients({ ...query, attention: "summary" }, request),
    { ok: false, error: { status: 503, code: "unavailable", certificateStateMismatch: true } },
    "summary with selectionCursor");

  payload = { ...onlyPage, total: 1, attentionTotal: 2, attentionUnknown: 2,
    items: [{ id: "pc1", attentionReasons: ["version-below"] }] };
  assert.deepEqual(await inventory.listClients({ ...query, attention: "only", status: "delayed" }, request),
    { ok: true, data: payload });
  payload = { scopeRevision: request.scopeRevision };
  assert.deepEqual(await inventory.listClients({ ...query, attention: "only" }, request),
    { ok: true, data: payload });
});
