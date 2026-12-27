import assert from "node:assert/strict";
import { test } from "node:test";
import { validBulkPreflightPage } from "./bulkPreflight.ts";
import { validGroupPreflightPage } from "./groupPreflight.ts";
import { inventory } from "./inventory.ts";

const scopeRevision = "scope";
const asOf = "2026-12-27T00:03:00.000Z";
const receivedAt = "2026-12-27T00:00:00.000Z";
const old = "2026-12-26T23:59:59.999Z";
const future = "2026-12-27T00:03:00.001Z";
const body = { targets: [{ id: "pc", editVersion: "a".repeat(64) }] };
const evidence = { source: "desktop", version: "1.0.0-rc.2", target: "1.0.0-rc.10", state: "below", receivedAt };
const unreported = { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null };
const preflight = { arch: "arm64", space: "enough", requiredMiB: 1, receivedAt, screen: "granted", input: "unknown" };
const legacy = { id: "pc", generation: 1, os: "macos", status: "enough", preflight };
const item = { ...legacy, versionEvidence: evidence };
const page = { scopeRevision, asOf, items: [item] };
const missing = { ...item, status: "missing", preflight: null };
const blocked = { ...missing, status: "outage" };
const never = { ...blocked, os: "unknown", status: "never", versionEvidence: unreported };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("version evidence requires exact fields, SemVer precedence and matching state", () => {
  const valid = (versionEvidence: unknown) => validBulkPreflightPage(
    { ...page, items: [{ ...item, versionEvidence }] }, body, scopeRevision, true,
  );
  assert.equal(valid(evidence), true);
  for (const [version, target, state] of [
    ["9007199254740992.0.0", "9007199254740993.0.0", "below"],
    ["1.0.0-9007199254740992", "1.0.0-9007199254740993", "below"],
    ["1.0.0-9", "1.0.0-beta", "below"],
    ["1.0.0-alpha", "1.0.0-alpha.1", "below"],
    ["1.0.0-alpha-with-dash", "1.0.0", "below"],
    ["1.0.0", "1.0.0-rc", "met"],
    ["1.0.0+001", "1.0.0+002", "met"],
    ["1.0.0", null, "unconfigured"],
  ]) {
    assert.equal(valid({ ...evidence, source: "other", version, target, state }), true, String(version));
  }
  for (const change of [
    { extra: true }, { source: "browser" }, { source: "unreported" }, { version: null },
    { version: "01.0.0" }, { version: "1.0.0-rc.02" }, { version: "1.0.0+" },
    { version: "1".repeat(125) + ".0.0" }, { target: "v1.0.0" }, { state: "met" },
    { target: null }, { state: "unknown" }, { receivedAt: undefined },
  ]) {
    assert.equal(valid({ ...evidence, ...change }), false, JSON.stringify(change));
  }
  assert.equal(valid(null), false);
});

test("version evidence binds OS, report age and preflight receipt", () => {
  const valid = (row: object) => validBulkPreflightPage({ ...page, items: [row] }, body, scopeRevision, true);
  for (const status of ["never", "outage", "suspended"]) {
    assert.equal(valid({ ...never, status }), true);
  }
  for (const timestamp of [old, future]) {
    const versionEvidence = { ...evidence, receivedAt: timestamp };
    assert.equal(valid({ ...missing, status: "stale", versionEvidence }), true);
    assert.equal(valid({ ...missing, versionEvidence }), false);
    assert.equal(valid({ ...blocked, versionEvidence }), true);
    assert.equal(valid({ ...blocked, status: "suspended", versionEvidence }), true);
  }
  assert.equal(valid(missing), true);
  assert.equal(valid({ ...missing, versionEvidence: { ...evidence, receivedAt: asOf } }), true);
  for (const row of [
    { ...missing, status: "stale" }, { ...missing, versionEvidence: unreported },
    { ...never, status: "missing" }, { ...never, versionEvidence: evidence },
    { ...never, status: "outage", versionEvidence: evidence }, { ...blocked, versionEvidence: unreported },
    { ...never, versionEvidence: { ...unreported, target: "1.0.0" } },
    ...[asOf, old, future, null, "2026-02-30T00:00:00.000Z", receivedAt.replace(".000Z", "Z")]
      .map(receivedAt => ({ ...item, versionEvidence: { ...evidence, receivedAt } })),
  ]) {
    assert.equal(valid(row), false, JSON.stringify(row));
  }
});

test("only opted-in bulk preflight accepts version evidence and sends its header", async t => {
  let payload: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(payload));
  for (const includeVersionEvidence of [true, false, undefined]) {
    assert.deepEqual(await inventory.previewPreflight!(body, { scopeRevision, includeVersionEvidence }),
      includeVersionEvidence ? { ok: true, data: page } : unavailable);
  }
  payload = { ...page, items: [legacy] };
  assert.deepEqual(await inventory.previewPreflight!(body, { scopeRevision, includeVersionEvidence: true }), unavailable);
  assert.deepEqual(await inventory.previewPreflight!(body, { scopeRevision }), { ok: true, data: payload });
  for (const [index, call] of fetch.mock.calls.entries()) {
    const [url, options] = call.arguments;
    assert.equal(url, "/api/management/preflight-preview");
    assert.equal(options.body, JSON.stringify(body));
    assert.equal(new Headers(options.headers).get("X-Rete-Version-Evidence"), [0, 3].includes(index) ? "1" : null);
  }
  const query = { siteId: "site", groupId: null, reason: null, device: null };
  const group = { ...page, ...query, total: 1,
    counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 1, evidence: 0, clear: 0 } };
  assert.equal(validGroupPreflightPage({ ...group, items: [legacy] }, query), true);
  assert.equal(validGroupPreflightPage(group, query), false);
});

test("opt-in preserves cancellation and late access failures", async t => {
  let status = 200;
  const preview = (signal: AbortSignal) =>
    inventory.previewPreflight!(body, { scopeRevision, signal, includeVersionEvidence: true });
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return Response.json(page, { status });
  });
  controller.abort();
  await assert.rejects(preview(controller.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  controller = new AbortController();
  await assert.rejects(preview(controller.signal), { name: "AbortError" });
  for (const [denial, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    status = denial;
    assert.deepEqual(await preview(controller.signal), { ok: false, error: { status, code } });
  }
});
