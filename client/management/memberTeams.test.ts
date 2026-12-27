import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { memberScopesPath, validMemberScopePage } from "./memberScopes.ts";

const base = { role: "viewer", siteId: "서울 + 본사", member: "viewer", cursor: null } as const;
const query = { ...base, team: "123" };
const row = {
  id: "viewer", label: "조회자", role: "viewer", siteIds: [base.siteId], teamIds: ["123", "Z"],
} as const;
const page = {
  scopeRevision: "scope", role: base.role, siteId: base.siteId, member: base.member,
  counts: { admin: 0, viewer: 1 }, items: [row], nextCursor: null, team: query.team,
  teams: [{ id: "123", label: "지원" }, { id: "Z", label: "지원" }, { id: "a", label: "빈 팀" }],
} satisfies MemberScopePage;
const binding = { device: "device", generation: 1 };
const deviceQuery = { ...query, ...binding };
const devicePage = { ...page, ...binding };

test("member team query encodes selectors with or without a valid device binding", () => {
  for (const team of ["*", "~", "123"]) {
    const path = memberScopesPath({ ...base, team });
    assert.ok(path);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(path.split("?")[1])), {
      role: base.role, site: base.siteId, member: base.member, team,
    });
    const devicePath = memberScopesPath({ ...deviceQuery, team });
    assert.ok(devicePath);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(devicePath.split("?")[1])), {
      role: base.role, site: base.siteId, member: base.member, team,
      device: binding.device, generation: String(binding.generation),
    });
  }
  for (const team of [123, null, [], "", " ", "a&role=admin", "Z\n", "a".repeat(65)]) {
    assert.equal(memberScopesPath({ ...base, team } as MemberScopeQuery), null);
  }
  assert.equal(memberScopesPath({ ...query, generation: 1 }), null);
  assert.equal(memberScopesPath({ ...query, device: binding.device }), null);
  assert.equal(memberScopesPath({ ...deviceQuery, siteId: null }), null);
  assert.equal(memberScopesPath({ ...deviceQuery, generation: 0 }), null);
  assert.doesNotMatch(memberScopesPath(base)!, /[?&]team=/);
});

test("device team pages enforce both exact contracts and minimize viewer sites", () => {
  assert.equal(validMemberScopePage(devicePage, deviceQuery), true);
  assert.equal(validMemberScopePage({ ...devicePage, team: "*" }, { ...deviceQuery, team: "*" }), true);
  assert.equal(validMemberScopePage({ ...devicePage, team: "~", items: [{ ...row, teamIds: [] }] },
    { ...deviceQuery, team: "~" }), true);
  const legacyQuery = { ...base, ...binding };
  const { team, teams, ...legacyPage } = devicePage;
  const { teamIds, ...legacyRow } = row;
  assert.equal(validMemberScopePage({ ...legacyPage, items: [legacyRow] }, legacyQuery), true);
  assert.equal(validMemberScopePage(devicePage, legacyQuery), false);
  assert.equal(validMemberScopePage(devicePage, query), false);
  for (const invalid of [
    page,
    legacyPage,
    { ...devicePage, device: "other" },
    { ...devicePage, generation: 2 },
    { ...devicePage, siteId: "other" },
    { ...devicePage, extra: true },
    { ...devicePage, items: [legacyRow] },
    { ...devicePage, items: [{ ...row, teamIds: ["Z"] }] },
    { ...devicePage, items: [{ ...row, siteIds: [base.siteId, "other"] }] },
    { ...devicePage, items: [{ ...row, siteIds: ["other"] }] },
  ]) {
    assert.equal(validMemberScopePage(invalid, deviceQuery), false, JSON.stringify(invalid));
  }
});

test("member team pages validate exact keys, sorted catalog, references and filter intersection", () => {
  assert.equal(validMemberScopePage(page, query), true);
  assert.equal(validMemberScopePage(page, base), false);
  const { team, teams, ...legacy } = page;
  const { teamIds, ...legacyRow } = row;
  assert.equal(validMemberScopePage({ ...legacy, items: [legacyRow] }, base), true);
  assert.equal(validMemberScopePage({ ...legacy, items: [legacyRow] }, query), false);
  assert.equal(validMemberScopePage({ ...page, items: [legacyRow] }, query), false);
  assert.equal(validMemberScopePage({ ...legacy, teams }, base), false);
  assert.equal(validMemberScopePage({ ...page, team: "*" }, { ...query, team: "*" }), true);
  const unassigned = { ...page, team: "~", items: [{ ...row, teamIds: [] }] };
  assert.equal(validMemberScopePage({ ...unassigned, teams: [] }, { ...query, team: "~" }), true);
  assert.equal(validMemberScopePage({ ...page, team: "~" }, { ...query, team: "~" }), false);
  const empty = { ...page, team: "a", counts: { admin: 0, viewer: 0 }, items: [] };
  assert.equal(validMemberScopePage(empty, { ...query, team: "a" }), true);
  assert.equal(validMemberScopePage({ ...empty, team: "missing" }, { ...query, team: "missing" }), false);

  for (const invalid of [
    { ...page, team: "~" },
    { ...page, teams: [...teams].reverse() },
    { ...page, teams: [teams[0], teams[0]] },
    { ...page, teams: [{ ...teams[0], extra: true }] },
    { ...page, teams: Array.from({ length: 101 }, (_, i) => ({ id: String(i + 100), label: "팀" })) },
    ...["", " 팀", "팀 ", "팀\u0085", "팀".repeat(81)].map(label => ({
      ...page, teams: [{ ...teams[0], label }, ...teams.slice(1)],
    })),
    ...[[], ["Z"], ["123", "Z", "missing"], ["Z", "123"], ["123", "123"]].map(teamIds => ({
      ...page, items: [{ ...row, teamIds }],
    })),
    { ...page, counts: { admin: 1, viewer: 1 } },
    { ...page, items: [{ ...row, id: "other" }] },
    { ...page, items: [{ ...row, siteIds: ["other"] }] },
    { ...page, items: [{ ...row, role: "admin", siteIds: null }] },
  ]) {
    assert.equal(validMemberScopePage(invalid, query), false, JSON.stringify(invalid));
  }
});

test("member team pages keep the 20+1 cursor and role counts", () => {
  const filters = { ...query, member: null };
  const cursor = "cGFnZQ." + "A".repeat(43);
  const rows = Array.from({ length: 21 }, (_, i) => ({
    ...row, id: "viewer-" + String(i).padStart(2, "0"),
  }));
  const first = {
    ...page, member: null, counts: { admin: 2, viewer: 21 }, items: rows.slice(0, 20), nextCursor: cursor,
  };
  const last = { ...first, items: rows.slice(20), nextCursor: null };
  assert.equal(validMemberScopePage(first, filters), true);
  assert.equal(validMemberScopePage(last, { ...filters, cursor }), true);
  assert.equal(validMemberScopePage(last, filters), false);
  assert.equal(validMemberScopePage(first, { ...filters, cursor }), false);
});

test("inventory member team adapter works without a browser and rejects malformed replies", async t => {
  const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => response);
  const read = inventory.listMemberScopes!;
  assert.deepEqual(await read({ ...query, team: 123 } as unknown as MemberScopeQuery, request), {
    ok: false, error: { status: 400, code: "invalid-query" },
  });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await read(query, request), { ok: true, data: page });
  const [url, options] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management" + memberScopesPath(query));
  assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(options.signal, request.signal);

  response = Response.json({ ...page, items: [{ ...row, teamIds: ["missing"] }] });
  assert.deepEqual(await read(query, request), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ ...page, scopeRevision: "other" });
  assert.deepEqual(await read(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({ code: "invalid-query" }, { status: 400 });
  assert.deepEqual(await read(query, request), { ok: false, error: { status: 400, code: "invalid-query" } });

  response = Response.json(devicePage);
  assert.deepEqual(await read(deviceQuery, request), { ok: true, data: devicePage });
  assert.equal(fetch.mock.calls.at(-1)?.arguments[0], "/api/management" + memberScopesPath(deviceQuery));
  response = Response.json({ ...devicePage, generation: 2 });
  assert.deepEqual(await read(deviceQuery, request), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ code: "not-found" }, { status: 404 });
  assert.deepEqual(await read(deviceQuery, request), { ok: false, error: { status: 404, code: "not-found" } });
});
