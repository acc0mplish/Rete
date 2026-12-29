import assert from "node:assert/strict";
import { test } from "node:test";

import {
  exportAuditPreview, lastDayAuditQuery, loadAuditPreview, matchedAuditExport, parseAuditPreview,
} from "../../management/auditPreview.ts";

const day = 86_400_000;
const query = lastDayAuditQuery("fixture-device", 2, 31 * day);
const row = {
  source: "device", sequence: 1, receivedAt: query.from, timestamp: 0, event: 7, module: "ui.branding", reason: 6,
};
const envelope = { previewId: "00000000-0000-4000-8000-000000000001", rows: [row] };
const request = { scopeRevision: "fixture-scope", signal: new AbortController().signal };

test("preview and export validate exact shapes and keep an immutable, ordered projection", () => {
  const first = { ...row };
  const second = { ...row, sequence: 3 };
  const preview = parseAuditPreview({ previewId: envelope.previewId, rows: [first, second] }, query);
  assert.ok(preview);
  assert.ok(Object.isFrozen(preview) && Object.isFrozen(preview.rows) && preview.rows.every(Object.isFrozen));
  first.reason = 7;
  assert.equal(preview.rows[0].reason, 6);
  assert.equal(matchedAuditExport({ rows: [row, second], version: 1 }, preview, query),
    JSON.stringify({ version: 1, rows: [row, second] }));
  for (const candidate of [
    { version: "1", rows: [row, second] }, { version: 1, rows: [second, row] },
    { version: 1, rows: [row] }, { version: 1, rows: [first, second] },
    { version: 1, rows: [row, second], previewId: envelope.previewId },
  ]) assert.equal(matchedAuditExport(candidate, preview, query), null);

  const empty = parseAuditPreview({ ...envelope, rows: [] }, query);
  assert.ok(empty);
  assert.equal(matchedAuditExport({ version: 1, rows: [] }, empty, query), '{"version":1,"rows":[]}');
});

test("rejects malformed rows, unexpected fields, and values outside the device audit contract", () => {
  const getter = Object.defineProperty({ ...row }, "module", {
    get() { throw new Error("must not read accessor"); },
  });
  for (const value of [
    null, { ...row, source: "admin" }, { ...row, receivedAt: query.until },
    { ...row, receivedAt: query.from - 1 }, { ...row, timestamp: Number.MAX_SAFE_INTEGER + 1 },
    { ...row, sequence: 0 }, { ...row, sequence: 1.5 }, { ...row, event: -1 },
    { ...row, event: 10 }, { ...row, module: "" }, { ...row, module: "private.data" },
    { ...row, reason: 5 }, { ...row, event: 0, reason: 15 }, { ...row, reason: "6" },
    { ...row, session: "synthetic" }, { ...row, hash: "synthetic" },
    { ...row, summary: [] }, { ...row, [Symbol("extra")]: true },
    { ...row, ["__proto__"]: "extra" }, Object.create(row), getter,
  ]) assert.equal(parseAuditPreview({ ...envelope, rows: [value] }, query), null);

  assert.ok(parseAuditPreview({ ...envelope, rows: [{ ...row, event: 9, module: "", reason: 255 }] }, query));
  for (const rows of [[row, row], Array(1), Array.from({ length: 101 }, (_, index) => ({ ...row, sequence: index + 1 }))]) {
    assert.equal(parseAuditPreview({ ...envelope, rows }, query), null);
  }
  for (const previewId of ["", "id\n", "id with spaces", "a".repeat(513), null]) {
    assert.equal(parseAuditPreview({ ...envelope, previewId }, query), null);
  }
  assert.equal(parseAuditPreview({ ...envelope, secret: true }, query), null);
});

test("posts only the scoped JSON contract and rejects bad ranges before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    assert.equal(init.signal, request.signal);
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(headers.get("Content-Type"), "application/json");
    switch (path) {
      case "/api/management/audit-preview":
        assert.deepEqual(JSON.parse(String(init.body)), query);
        return Response.json(envelope);
      case "/api/management/audit-export":
        assert.deepEqual(JSON.parse(String(init.body)), { previewId: envelope.previewId });
        return Response.json({ version: 1, rows: [row] });
      default: throw new Error("Unexpected path");
    }
  });
  assert.equal(query.until - query.from, day);
  for (const invalid of [{ ...query, from: day - 1 }, { ...query, generation: 0 },
    { ...query, until: query.from }, { ...query, id: "fixture\n" }]) {
    assert.deepEqual(await loadAuditPreview(invalid, request), { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(parseAuditPreview(envelope, { ...query, from: day }));
  const preview = await loadAuditPreview(query, request);
  assert.ok(preview.ok);
  const result = await exportAuditPreview(preview.data, query, request);
  assert.deepEqual(result, { ok: true, data: JSON.stringify({ version: 1, rows: [row] }) });
  assert.equal(fetch.mock.callCount(), 2);
});

test("preserves access failures and rejects non-JSON, malformed JSON, and aborted requests", async t => {
  let response = new Response(null, { status: 401 });
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await loadAuditPreview(query, request), { ok: false, error: { status: 401, code: "unauthenticated" } });
  response = new Response(null, { status: 403 });
  assert.deepEqual(await loadAuditPreview(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (const invalid of [new Response(JSON.stringify(envelope)),
    new Response("{", { headers: { "Content-Type": "application/json" } })]) {
    response = invalid;
    assert.equal((await loadAuditPreview(query, request)).ok, false);
  }
  assert.equal((await loadAuditPreview(query, { ...request, signal: AbortSignal.abort() })).ok, false);
  assert.equal(fetch.mock.callCount(), 4);
});
