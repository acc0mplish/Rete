import assert from "node:assert/strict";
import { test } from "node:test";
import type { GroupChangeItem, GroupChangesPage, GroupChangesQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getGroupChanges = inventory.getGroupChanges!;
const query = { siteId: "site-a", groupId: "a".repeat(64), field: "group", device: "device-a" } as const;
const siteQuery = { siteId: query.siteId, groupId: null, field: null, device: null };
const asOf = "2026-12-28T12:00:00.000Z";
const item = {
  id: query.device, generation: 1, actorId: "admin-a", receivedAt: asOf, fields: ["group", "alias"],
} satisfies GroupChangeItem;
const page = { ...query, asOf, scopeRevision: "scope", hasMore: false, items: [item] } satisfies GroupChangesPage;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("group changes sends filters, scope revision and signal", async t => {
  let body: GroupChangesPage = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  assert.deepEqual(await getGroupChanges(query, request), { ok: true, data: page });
  body = { ...page, ...siteQuery, items: [] };
  assert.deepEqual(await getGroupChanges(siteQuery, request), { ok: true, data: body });
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/group-changes?site=site-a&group=" + query.groupId + "&field=group&device=device-a",
    "/api/management/group-changes?site=site-a",
  ]);
  for (const call of fetch.mock.calls) {
    assert.deepEqual(call.arguments[1], {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
    });
  }
});

test("group changes rejects invalid query values before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const invalid of [
    { ...query, siteId: "" }, { ...query, siteId: "a&device=b" },
    { ...query, groupId: "" }, { ...query, groupId: "A".repeat(64) }, { ...query, groupId: "a".repeat(65) },
    { ...query, field: "" }, { ...query, field: "Group" }, { ...query, field: undefined },
    { ...query, device: "" }, { ...query, device: "a".repeat(65) }, { ...query, device: "a/b" },
  ]) {
    assert.deepEqual(await getGroupChanges(invalid as GroupChangesQuery, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("group changes validates response keys, query echoes, pagination and rows", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const invalidItems = [
    null, { ...item, id: "device-b" }, { ...item, id: "" }, { ...item, actorId: "" },
    { ...item, actorId: "issuer/subject" }, { ...item, generation: 0 }, { ...item, generation: 1.5 },
    { ...item, generation: Number.MAX_SAFE_INTEGER + 1 }, { ...item, receivedAt: "2026-12-28T12:00:00Z" },
    { ...item, fields: [] }, { ...item, fields: ["alias"] }, { ...item, fields: ["group", "group"] },
    { ...item, fields: ["group", "label"] }, { ...item, fields: "group" }, { ...item, binding: "private" },
  ];
  for (const invalid of [
    null, { ...page, sequence: 1 }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, scopeRevision: " " }, { ...page, siteId: "site-b" }, { ...page, groupId: null },
    { ...page, field: "owner" }, { ...page, device: null }, { ...page, device: undefined },
    { ...page, hasMore: "false" }, { ...page, hasMore: true }, { ...page, items: Array(21).fill(item) },
    ...invalidItems.map(row => ({ ...page, items: [row] })),
  ]) {
    body = invalid;
    assert.deepEqual(await getGroupChanges(query, request), unavailable, JSON.stringify(invalid));
  }
  for (const hasMore of [false, true]) {
    body = { ...page, hasMore, items: Array(20).fill(item) };
    assert.deepEqual(await getGroupChanges(query, request), { ok: true, data: body });
  }
  body = { ...page, scopeRevision: "other-scope" };
  assert.deepEqual(await getGroupChanges(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("group changes preserves late auth errors and discards other aborted results", async t => {
  let controller = new AbortController();
  let response = Response.json({ code: "not-found" }, { status: 404 });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  assert.deepEqual(await getGroupChanges(query, request), { ok: false, error: { status: 404, code: "not-found" } });
  await assert.rejects(getGroupChanges(query, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getGroupChanges(query, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  for (const result of [Response.json(page), Response.json({ code: "not-found" }, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(getGroupChanges(query, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
});
