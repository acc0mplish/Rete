import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { memberScopesPath, validMemberScopePage } from "./memberScopes.ts";

const query = {
  role: null, siteId: "site + 1", member: null, cursor: null, device: "device_1", generation: 7,
} satisfies MemberScopeQuery;
const { cursor: _, ...target } = query;
const page = {
  ...target,
  scopeRevision: "scope",
  counts: { admin: 1, viewer: 1 },
  items: [
    { id: "admin", label: "Admin", role: "admin", siteIds: null },
    { id: "viewer", label: "Viewer", role: "viewer", siteIds: [query.siteId] },
  ],
  nextCursor: null,
} satisfies MemberScopePage;

test("device readers requires a valid site and device generation pair", () => {
  const path = memberScopesPath({ ...query, role: "viewer", member: "viewer", cursor: "next" });
  assert.equal(path, "/member-scopes?role=viewer&site=site+%2B+1&member=viewer&cursor=next&device=device_1&generation=7");
  assert.ok(memberScopesPath({ ...query, generation: Number.MAX_SAFE_INTEGER }));
  for (const invalid of [
    { device: undefined }, { generation: undefined }, { device: "device&other" },
    { device: "a".repeat(65) }, { siteId: null }, { siteId: " " }, { generation: 0 },
    { generation: -1 }, { generation: 1.5 }, { generation: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.equal(memberScopesPath({ ...query, ...invalid }), null);
    assert.equal(validMemberScopePage(page, { ...query, ...invalid }), false);
  }
});

test("device readers requires exact target echoes and one selected site for viewers", () => {
  assert.equal(validMemberScopePage(page, query), true);
  const { device, generation, ...legacyPage } = page;
  assert.equal(validMemberScopePage(legacyPage, query), false);
  assert.equal(validMemberScopePage(page, { ...query, device: undefined, generation: undefined }), false);
  for (const invalid of [
    { ...legacyPage, device }, { ...legacyPage, generation },
    { ...page, device: "other" }, { ...page, generation: "7" }, { ...page, generation: 8 },
    { ...page, siteId: "other" }, { ...page, extra: true },
  ]) {
    assert.equal(validMemberScopePage(invalid, query), false);
  }
  for (const siteIds of [[], ["other"], ["other", query.siteId], [query.siteId, query.siteId]]) {
    assert.equal(validMemberScopePage({
      ...page, items: [page.items[0], { ...page.items[1], siteIds }],
    }, query), false);
  }
  assert.equal(validMemberScopePage({ ...page, counts: { admin: 0, viewer: 0 }, items: [] }, query), true);
});

test("inventory requests device readers and preserves a missing target response", async t => {
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => response);
  const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
  const read = inventory.listMemberScopes!;
  assert.deepEqual(await read({ ...query, generation: undefined }, request), {
    ok: false, error: { status: 400, code: "invalid-query" },
  });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await read(query, request), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0]?.arguments[0], "/api/management" + memberScopesPath(query));

  response = Response.json({ ...page, generation: 8 });
  assert.deepEqual(await read(query, request), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ code: "not-found" }, { status: 404 });
  assert.deepEqual(await read(query, request), { ok: false, error: { status: 404, code: "not-found" } });
});
