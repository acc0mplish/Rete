import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamBookCommand } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const teamBook = inventory.teamBook!;
const request = { scopeRevision: "scope", signal: new AbortController().signal, admin: true };
const previous = "a".repeat(64);
const teams = [{ id: "A", label: "합성 팀 A" }, { id: "a", label: "합성 팀 a" }];
const row = {
  grantId: "00000000-0000-4000-8000-000000000001",
  teamId: teams[0].id, teamLabel: teams[0].label, id: "pc1", siteId: " 서울 ",
  generation: 1, expiresAt: "2026-12-28T01:00:00.000Z",
};
const other = { ...row, grantId: "00000000-0000-4000-8000-000000000002",
  teamId: teams[1].id, teamLabel: teams[1].label };
const page = {
  scopeRevision: request.scopeRevision, asOf: "2026-12-28T00:00:00.000Z",
  revision: "b".repeat(64), teams, items: [row, other],
};
const share = { action: "share", id: row.id, teamId: row.teamId,
  editVersion: "c".repeat(64), revision: previous } as const;
const revoke = { action: "revoke", grantId: row.grantId, revision: previous } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("team book sends scoped GET and exact POST and checks command results", async t => {
  let payload = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init: RequestInit) => Response.json(payload));

  assert.deepEqual(await teamBook(null, request), { ok: true, data: page });
  assert.deepEqual(await teamBook(share, request), { ok: true, data: page });
  for (const [index, command] of [null, share].entries()) {
    const [path, options] = fetch.mock.calls[index].arguments;
    assert.equal(path, "/api/management/team-book");
    assert.equal(options.signal, request.signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.method, command ? "POST" : "GET");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(headers.get("Content-Type"), command ? "application/json" : null);
    assert.equal(options.body, command ? JSON.stringify(command) : undefined);
    if (command) assert.equal(options.referrerPolicy, "strict-origin");
  }

  assert.deepEqual(await teamBook(revoke, request), unavailable);
  payload = { ...page, items: [other] };
  assert.deepEqual(await teamBook(share, request), unavailable);
  assert.deepEqual(await teamBook(revoke, request), { ok: true, data: payload });
  payload = { ...page, revision: previous };
  assert.deepEqual(await teamBook(share, request), unavailable);
});

test("team book validates exact fields, scope, role, ordering, consistency and expiration", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const invalid of [
    { ...page, extra: true },
    { ...page, asOf: "2026-02-30T00:00:00.000Z" },
    { ...page, revision: null },
    { ...page, teams: [...teams].reverse() },
    { ...page, teams: [teams[0], teams[0]] },
    { ...page, teams: [{ ...teams[0], memberIds: [] }] },
    { ...page, items: [other, row] },
    { ...page, items: [row, { ...other, grantId: row.grantId }] },
    { ...page, items: [row, { ...row, grantId: other.grantId }] },
    { ...page, items: [row, { ...other, generation: 2 }] },
    { ...page, items: [{ ...row, siteId: " " }] },
    { ...page, items: [{ ...row, generation: 2 ** 53 }] },
    { ...page, items: [{ ...row, generation: 0 }] },
    { ...page, items: [{ ...row, grantId: row.grantId.replace("-4000-", "-5000-") }] },
    { ...page, items: [{ ...row, teamLabel: "다른 팀" }] },
    { ...page, items: [{ ...row, fingerprint: "fixture" }] },
    { ...page, items: [{ ...row, expiresAt: page.asOf }] },
    { ...page, items: [{ ...row, expiresAt: "2026-12-28T01:00:00.001Z" }] },
    { ...page, items: Array.from({ length: 101 }, () => row) },
  ]) {
    payload = invalid;
    assert.deepEqual(await teamBook(null, request), unavailable, JSON.stringify(invalid));
  }
  payload = { ...page, scopeRevision: "other-scope" };
  assert.deepEqual(await teamBook(null, request), forbidden);

  const viewer = { ...request, admin: false };
  payload = page;
  assert.deepEqual(await teamBook(null, viewer), unavailable);
  payload = { ...page, teams: [], revision: null };
  assert.deepEqual(await teamBook(null, viewer), { ok: true, data: payload });
  payload = { ...page, teams: [], revision: null, items: [
    row, { ...row, id: "pc2", grantId: other.grantId, teamLabel: "다른 팀" },
  ] };
  assert.deepEqual(await teamBook(null, viewer), unavailable);
});

test("team book rejects invalid commands and preserves API errors and aborts", async t => {
  const controller = new AbortController();
  const abort = new Error("fixture abort");
  const active = { ...request, signal: controller.signal };
  let reply = () => Response.json({ code: "stale-team-book" }, { status: 409 });
  const fetch = t.mock.method(globalThis, "fetch", async () => reply());

  for (const invalid of [
    { ...share, extra: true }, { ...share, editVersion: "A".repeat(64) },
    { ...share, revision: "a".repeat(63) }, { ...revoke, grantId: "invalid" },
  ]) {
    assert.deepEqual(await teamBook(invalid as TeamBookCommand, active),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.deepEqual(await teamBook(share, { ...active, admin: false }), forbidden);
  assert.deepEqual(await teamBook(null, { ...active, scopeRevision: " " }), forbidden);
  assert.equal(fetch.mock.callCount(), 0);

  assert.deepEqual(await teamBook(share, active), { ok: false, error: { status: 409, code: "stale-team-book" } });
  reply = () => Response.json({ code: "unknown" }, { status: 409 });
  assert.deepEqual(await teamBook(share, active), unavailable);
  for (const [status, code] of [[400, "invalid-query"], [401, "unauthenticated"],
    [403, "forbidden"], [403, "no-membership"], [404, "not-found"]] as const) {
    reply = () => Response.json({ code }, { status });
    assert.deepEqual(await teamBook(share, active), { ok: false, error: { status, code } });
  }

  reply = () => {
    controller.abort(abort);
    return Response.json({ code: "no-membership" }, { status: 403 });
  };
  assert.deepEqual(await teamBook(null, active), { ok: false, error: { status: 403, code: "no-membership" } });
  await assert.rejects(teamBook(null, active), abort);
  const late = new AbortController();
  reply = () => {
    late.abort(abort);
    return Response.json(page);
  };
  await assert.rejects(teamBook(null, { ...request, signal: late.signal }), abort);
});
