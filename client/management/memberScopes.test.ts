import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopeItem, MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { memberScopesPath, validMemberScopePage } from "./memberScopes.ts";

const query: MemberScopeQuery = { role: null, siteId: " 서울 + & 본사 ", member: null, cursor: null };
const admin: MemberScopeItem = { id: "admin", label: " 운영 관리자 ", role: "admin", siteIds: null };
const viewer: MemberScopeItem = { id: "Viewer", label: "조회자", role: "viewer", siteIds: [query.siteId!] };
const page: MemberScopePage = {
  scopeRevision: "scope", role: null, siteId: query.siteId, member: null,
  counts: { admin: 1, viewer: 1 }, items: [admin, viewer], nextCursor: null,
};
const cursor = "cGFnZQ." + "A".repeat(43);

test("member scopes round-trips site IDs and encodes optional filters", () => {
  const path = memberScopesPath({ ...query, role: "viewer", member: viewer.id, cursor });
  assert.ok(path?.startsWith("/member-scopes?"));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(path!.split("?")[1])), {
    role: "viewer", site: query.siteId, member: viewer.id, cursor,
  });
  assert.equal(memberScopesPath({ ...query, siteId: null }), "/member-scopes");
  assert.equal(memberScopesPath({ ...query, siteId: " " }), null);
  assert.equal(memberScopesPath({ ...query, member: "viewer&role=admin" }), null);
});

test("member scopes checks exact keys, echoed filters, ordering and viewer site scope", () => {
  assert.equal(validMemberScopePage(page, query), true);
  const allSites = { ...query, siteId: null };
  assert.equal(validMemberScopePage({
    ...page, siteId: null, items: [admin, { ...viewer, siteIds: [] }],
  }, allSites), true);
  for (const invalid of [
    { ...page, extra: true },
    { ...page, siteId: query.siteId!.trim() },
    { ...page, member: admin.id },
    { ...page, role: "viewer" },
    { ...page, counts: { ...page.counts, extra: 0 } },
    { ...page, counts: { admin: Number.MAX_SAFE_INTEGER, viewer: 1 } },
    { ...page, items: [viewer, admin] },
    { ...page, items: [admin, { ...viewer, id: admin.id }] },
    { ...page, items: [{ ...admin, siteIds: [] }, viewer] },
    { ...page, items: [admin, { ...viewer, siteIds: null }] },
    { ...page, items: [admin, { ...viewer, siteIds: [] }] },
    { ...page, items: [admin, { ...viewer, siteIds: ["other"] }] },
    { ...page, items: [admin, { ...viewer, siteIds: [query.siteId, query.siteId] }] },
    { ...page, items: [admin, { ...viewer, siteIds: ["z", query.siteId] }] },
    { ...page, items: [admin, { ...viewer, extra: "synthetic" }] },
  ]) {
    assert.equal(validMemberScopePage(invalid, query), false, JSON.stringify(invalid));
  }
});

test("member scopes checks member counts, selected-role counts and pagination", () => {
  const memberQuery = { ...query, role: "viewer", member: admin.id } as const;
  const empty = {
    ...page, role: "viewer", member: admin.id, counts: { admin: 1, viewer: 0 }, items: [],
  };
  assert.equal(validMemberScopePage(empty, memberQuery), true);
  assert.equal(validMemberScopePage({ ...empty, counts: { admin: 2, viewer: 0 } }, memberQuery), false);
  assert.equal(validMemberScopePage({ ...empty, items: [viewer] }, memberQuery), false);
  assert.equal(validMemberScopePage({ ...empty, nextCursor: cursor }, memberQuery), false);

  const rows = Array.from({ length: 20 }, (_, index) => ({
    ...viewer, id: "viewer-" + String(index).padStart(2, "0"),
  }));
  const viewerQuery = { ...query, role: "viewer" } as const;
  const first = {
    ...page, role: "viewer", counts: { admin: 1, viewer: 21 }, items: rows, nextCursor: cursor,
  };
  const next = { ...viewerQuery, cursor };
  const last = { ...first, items: [viewer], nextCursor: null };
  assert.equal(validMemberScopePage(first, viewerQuery), true);
  assert.equal(validMemberScopePage(last, next), true);
  for (const nextCursor of [null, "", "A".repeat(513) + cursor]) {
    assert.equal(validMemberScopePage({ ...first, nextCursor }, viewerQuery), false);
  }
  assert.equal(validMemberScopePage({ ...first, items: [...rows].reverse() }, viewerQuery), false);
  assert.equal(validMemberScopePage({ ...first, counts: { admin: 1, viewer: 41 } }, next), false);
  assert.equal(validMemberScopePage({ ...last, items: [] }, next), false);
});

test("member scopes sends scope revision and preserves authorization errors after cancellation", async t => {
  const readMemberScopes = inventory.listMemberScopes!;
  let controller = new AbortController();
  let response = Response.json(page);
  let abort = false;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => {
    if (abort) controller.abort();
    return response;
  });
  const read = () => readMemberScopes(query, { scopeRevision: page.scopeRevision, signal: controller.signal });
  assert.deepEqual(await read(), { ok: true, data: page });
  const [url, options] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management" + memberScopesPath(query));
  assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), page.scopeRevision);
  assert.equal(options.signal, controller.signal);

  response = Response.json({ ...page, scopeRevision: "other" });
  assert.deepEqual(await read(), { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({ ...page, extra: true });
  assert.deepEqual(await read(), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ code: "cursor-expired" }, { status: 400 });
  assert.deepEqual(await read(), { ok: false, error: { status: 400, code: "cursor-expired" } });

  abort = true;
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response(null, { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
  }
  for (const result of [Response.json(page), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(read(), { name: "AbortError" });
  }
});
