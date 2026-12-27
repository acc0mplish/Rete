import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ClientFilters, ClientPage, DeviceRow, Inventory, InventoryResult, LiveInventoryRequest,
} from "../../src/components/management/contracts.ts";
import { collectSelection, toggleSelection } from "../../src/components/management/querySelection.ts";

const revision = "r1";
const filters = {
  q: "device", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
} satisfies ClientFilters;
const request = { scopeRevision: revision };
const invalid = { ok: false, error: { status: 400, code: "invalid-query" } };

function row(id: string, editVersion = "v1"): DeviceRow {
  return {
    id, editVersion, name: id, alias: null, site: { id: "site", label: "Site" },
    group: null, owner: null, os: "linux", version: "1", lastReportAt: null, reportState: "never-reported",
  };
}

function page(items: readonly DeviceRow[], total: number, nextCursor: string | null): ClientPage {
  return {
    items, total, nextCursor, scopeRevision: revision, asOf: "2026-12-27T00:00:00Z",
    collection: [], planned: 0,
    counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": total, pending: 0 },
  };
}

function inventory(listClients: Inventory<LiveInventoryRequest>["listClients"]): Inventory<LiveInventoryRequest> {
  return {
    listClients,
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
}

const ok = (data: ClientPage): InventoryResult<ClientPage> => ({ ok: true, data });

test("collects exactly 2000 rows using one filter snapshot and the supplied signal", async () => {
  const active = { ...filters, sort: { ...filters.sort } };
  const signal = new AbortController().signal;
  const rows = Array.from({ length: 2000 }, (_, index) => row(String(index)));
  let calls = 0;
  const result = await collectSelection(inventory(async (query, current) => {
    assert.deepEqual(query, { ...filters, limit: 100, cursor: calls === 0 ? null : String(calls) });
    assert.equal(current.signal, signal);
    assert.equal(current.scopeRevision, revision);
    const offset = calls++ * 100;
    active.q = "changed";
    Object.assign(active.sort, { direction: "desc" });
    return ok(page(rows.slice(offset, offset + 100), rows.length, calls === 20 ? null : String(calls)));
  }), active, { ...request, signal });
  assert.equal(calls, 20);
  assert.deepEqual(result, { ok: true, data: rows });
});

const first = page([row("a")], 2, "next");
const last = page([row("b")], 2, null);

for (const [label, response] of Object.entries({
  "snapshot change": { ...last, asOf: "2026-12-27T00:01:00Z" },
  "total change": { ...last, total: 3 },
  "duplicate ID": { ...last, items: [row("a")] },
  "missing version": { ...last, items: [{ ...row("b"), editVersion: undefined }] },
  "blank version": { ...last, items: [row("b", " ")] },
  "empty final page": { ...last, items: [] },
  "too many rows": { ...last, items: [row("b"), row("c")] },
  "extra cursor after total": { ...last, nextCursor: "extra" },
})) {
  test(`rejects ${label} without returning partial rows`, async () => {
    const result = await collectSelection(inventory(async query => ok(query.cursor === null ? first : response)),
      filters, request);
    assert.deepEqual(result, invalid);
  });
}

test("rejects oversized totals, premature termination and repeated cursors", async () => {
  for (const response of [page([], 0, null), { ...first, total: 2001 }, { ...first, nextCursor: null }]) {
    assert.deepEqual(await collectSelection(inventory(async () => ok(response)), filters, request), invalid);
  }
  const repeated = inventory(async query => ok(page([row(query.cursor ?? "a")], 3, "next")));
  assert.deepEqual(await collectSelection(repeated, filters, request), invalid);
});

test("stops after 20 requests even when the server keeps supplying new cursors", async () => {
  let calls = 0;
  const source = inventory(async () => {
    const id = String(++calls);
    return ok(page([row(id)], 21, id));
  });
  assert.deepEqual(await collectSelection(source, filters, request), invalid);
  assert.equal(calls, 20);
});

test("rejects scope changes and preserves inventory errors after a partial traversal", async () => {
  const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
  const changed = inventory(async query => ok(query.cursor === null ? first : { ...last, scopeRevision: "r2" }));
  assert.deepEqual(await collectSelection(changed, filters, request), forbidden);

  for (const error of [
    { status: 400, code: "cursor-expired" }, { status: 401, code: "unauthenticated" },
    { status: 403, code: "no-membership" }, { status: 503, code: "unavailable" },
  ] as const) {
    const failure = { ok: false, error } as const;
    const source = inventory(async query => query.cursor === null ? ok(first) : failure);
    assert.equal(await collectSelection(source, filters, request), failure);
  }
});

test("discards late success after cancellation and returns late access errors", async () => {
  const abort = new AbortController();
  const source = inventory(async () => {
    abort.abort();
    return ok(first);
  });
  await assert.rejects(collectSelection(source, filters, { ...request, signal: abort.signal }),
    { name: "AbortError" });

  const lateAbort = new AbortController();
  const failure = { ok: false, error: { status: 401, code: "unauthenticated" } } as const;
  const late = inventory(async () => {
    lateAbort.abort();
    return failure;
  });
  assert.equal(await collectSelection(late, filters, { ...request, signal: lateAbort.signal }), failure);
});

test("toggles by ID, preserves previous versions and leaves unrelated rows selected", () => {
  const old = row("a");
  const newer = row("a", "v2");
  const other = row("b");
  const added = row("c");
  const initial = Object.freeze([old, other]);
  const selected = toggleSelection(initial, [newer, added, row("c", "v2")]);
  assert.deepEqual(selected, [old, other, added]);
  assert.deepEqual(toggleSelection(selected, [newer, added]), [other]);
  assert.equal(toggleSelection(initial, []), initial);
});

test("leaves combined selection limits to the caller", () => {
  const selected = Array.from({ length: 2000 }, (_, index) => row(String(index)));
  assert.equal(toggleSelection(selected, [row("extra")]).length, 2001);
});
