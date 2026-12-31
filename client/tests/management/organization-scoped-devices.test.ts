import assert from "node:assert/strict";
import { test } from "node:test";
import "../../management/scopedDevices/transport.test.ts";
import { createScopedDeviceEndpoint } from "../../../integration/management/organization/scoped-devices/endpoint.mjs";
import { parseDeviceSnapshot, type DeviceCommand, type DeviceSnapshot } from "../../management/scopedDevices/model.ts";
import type { ManagementSession } from "../../src/components/management/contracts.ts";

const MAX_AGE = 300_000, checkedAt = 1_800_000_000_000, directorySyncedAt = checkedAt - 60_000, now = checkedAt + 60_000;
const orgId = "org-1", accountId = "account-1", revision = "scope-rev-1";
const session: ManagementSession = {
  organization: { id: orgId, label: "Synthetic Org" }, principal: { id: accountId, label: "Synthetic Admin", role: "admin" },
  permissions: { clients: true, organization: true }, scopeRevision: revision, syncedAt: "2026-12-30T00:00:00.000Z",
  scope: { sites: [{ id: "site-1", label: "Site One" }, { id: "site-2", label: "Site Two" }],
    groups: [{ id: "group-1", label: "Group One", siteId: "site-1" }, { id: "group-2", label: "Group Two", siteId: "site-2" }], os: [] },
};
const row = { id: "device-1", name: "Synthetic Laptop", siteId: "site-1", groupId: "group-1" };
const row2 = { id: "device-2", name: "Synthetic Tablet", siteId: "site-2", groupId: "group-2" };
const listCmd: DeviceCommand = { action: "list", query: "  SYNTHETIC " };
const detailCmd: DeviceCommand = { action: "detail", id: row.id };
const exportCmd: DeviceCommand = { action: "export" };
function sample(overrides: Record<string, unknown> = {}) {
  return { organizationId: orgId, principalId: accountId, scopeRevision: revision, checkedAt,
    directorySyncedAt, canExport: true, rows: [row], ...overrides };
}
const read = (value: unknown, command: DeviceCommand = listCmd, current: ManagementSession = session, at = now) =>
  parseDeviceSnapshot(value, current, command, at);
test("accepts bound snapshots and enforces command constraints", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ ...row, id: `device-${i + 1}` }));
  for (const [value, command] of [
    [sample({ rows: [row, row2] }), listCmd], [sample(), detailCmd], [sample({ rows: [row, row2] }), exportCmd],
    [sample({ rows: [] }), listCmd], [sample({ rows: [] }), exportCmd], [sample({ rows: many }), listCmd],
    [sample({ canExport: false }), listCmd], [sample({ canExport: false }), detailCmd],
  ] as Array<[unknown, DeviceCommand]>) assert.ok(read(value, command));
  for (const [value, command] of [
    [sample({ rows: many.concat({ ...row, id: "device-201" }) }), listCmd], [sample(), { action: "list", query: "printer" }],
    [sample(), { action: "detail", id: row2.id }], [sample({ rows: [] }), detailCmd], [sample({ rows: [row, row2] }), detailCmd],
    [sample({ canExport: false }), exportCmd], [sample({ canExport: "true" }), listCmd],
  ] as Array<[unknown, DeviceCommand]>) assert.equal(read(value, command), null);
});
test("rejects malformed snapshots, arrays, fields, and duplicate IDs", () => {
  for (const value of [null, undefined, [], "snapshot", {}, new Date(checkedAt)]) assert.equal(read(value), null);
  const base = sample();
  for (const key of Object.keys(base)) {
    const value = { ...base }; delete (value as Record<string, unknown>)[key]; assert.equal(read(value), null);
  }
  for (const extra of ["token", "claims", "total", "nextCursor"]) assert.equal(read(sample({ [extra]: "x" })), null);
  const badRows: unknown[] = [null, {}, "rows", [row, { ...row }], [null], new Array(1), [{ ...row, email: "x" }]];
  for (const field of ["id", "name", "siteId", "groupId"] as const) {
    badRows.push([{ ...row, [field]: 1 }], [{ ...row, [field]: " " }]);
    const missing = { ...row }; delete (missing as Record<string, unknown>)[field]; badRows.push([missing]);
  }
  const extraArray = [row] as unknown[] & { extra?: string }; extraArray.extra = "x"; badRows.push(extraArray);
  for (const rows of badRows) assert.equal(read(sample({ rows })), null);
});
test("binds account, organization, revision, role, and review-derived scope", () => {
  for (const value of [sample({ organizationId: "org-2" }), sample({ principalId: "account-2" }), sample({ scopeRevision: "scope-rev-2" }),
    sample({ organizationId: "", principalId: "", scopeRevision: " " })]) assert.equal(read(value), null);
  const changed: ManagementSession[] = [
    { ...session, organization: { ...session.organization, id: "org-2" } }, { ...session, principal: { ...session.principal, id: "account-2" } },
    { ...session, scopeRevision: "scope-rev-2" }, { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, principal: { ...session.principal, role: "owner" } }, { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, permissions: { ...session.permissions, clients: false } },
  ];
  for (const current of changed) assert.equal(read(sample(), listCmd, current), null);
});
test("rejects stale, future, and malformed dates and enforces the freshness boundary", () => {
  for (const change of [{ checkedAt: now + 1 }, { directorySyncedAt: checkedAt + 1 }, { directorySyncedAt: now - MAX_AGE - 1 },
    { checkedAt: `${checkedAt}` }, { checkedAt: 0 }, { directorySyncedAt: 1.5 }, { checkedAt: Number.NaN },
    { directorySyncedAt: Number.POSITIVE_INFINITY }]) assert.equal(read(sample(change)), null);
  assert.ok(read(sample({ checkedAt: now, directorySyncedAt: now - MAX_AGE })));
  assert.ok(read(sample({ checkedAt: now, directorySyncedAt: now })));
  for (const at of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(read(sample(), listCmd, session, at), null);
});
test("rejects devices outside authorized site and group scope", () => {
  for (const bad of [{ ...row, siteId: "site-3" }, { ...row, groupId: "group-3" }, { ...row, siteId: "site-2" }, { ...row, groupId: "group-2" }])
    assert.equal(read(sample({ rows: [bad] })), null);
  assert.ok(read(sample({ rows: [row2] })));
  const empty: ManagementSession = { ...session, scope: { ...session.scope, sites: [], groups: [] } };
  assert.equal(read(sample({ rows: [row] }), listCmd, empty), null); assert.ok(read(sample({ rows: [] }), listCmd, empty));
});
type Wire = { status: number; body: unknown };
type Endpoint = (req: unknown, command: unknown) => Promise<Wire>;
type Review = { organizationId: string; principalId: string; scopeRevision: string; checkedAt: number; directorySyncedAt: number; rows: Array<{ id: string; role: string; permissions: string[] }> };
const encrypted = { socket: { encrypted: true } };
const defaultReview: Review = { organizationId: orgId, principalId: accountId, scopeRevision: revision,
  checkedAt, directorySyncedAt, rows: [{ id: accountId, role: "admin", permissions: ["device.read", "export", "member.read"] }] };
function fixture(options: { reviews?: readonly Review[]; list?: unknown; detail?: unknown; exportRows?: unknown } = {}) {
  const calls: string[] = []; let checked = 0;
  const reviews = options.reviews ?? [defaultReview];
  const orgConsole = {
    async open(_req: unknown) { calls.push("open"); return Symbol("session"); },
    async close(_session: symbol) { calls.push("close"); },
    async self(_session: symbol) {
      calls.push("self");
      const { rows, ...binding } = reviews[Math.min(checked++, reviews.length - 1)]!;
      const actor = rows.find(({ id }) => id === binding.principalId);
      if (!actor) throw { status: 403 };
      return { ...binding, role: actor.role, permissions: actor.permissions };
    },
    async list(_session: symbol, query: string) { calls.push(`list:${query}`); return Object.hasOwn(options, "list") ? options.list : [row]; },
    async detail(_session: symbol, id: string) { calls.push(`detail:${id}`); if (id !== row.id) throw { status: 404 }; return options.detail === undefined ? row : options.detail; },
    async exportRows(_session: symbol) { calls.push("exportRows"); return options.exportRows === undefined ? [row2] : options.exportRows; },
  };
  return { endpoint: createScopedDeviceEndpoint({ orgConsole }) as Endpoint, calls };
}
const keys = (value: unknown) => Object.keys(value as object).sort();
function accepted(result: Wire, rows: readonly (typeof row)[]): DeviceSnapshot {
  assert.equal(result.status, 200); const body = result.body as DeviceSnapshot;
  assert.deepEqual(keys(body), ["organizationId", "principalId", "scopeRevision", "checkedAt", "directorySyncedAt", "canExport", "rows"].sort());
  assert.deepEqual(body.rows, rows);
  for (const item of body.rows) assert.deepEqual(keys(item), ["id", "name", "siteId", "groupId"].sort());
  return body;
}
function denied(result: Wire, status: number) {
  assert.equal(result.status, status); assert.ok(result.body !== null && typeof result.body === "object" && !Array.isArray(result.body));
  assert.deepEqual(Object.keys(result.body as object), ["error"]);
  const { error } = result.body as { error: unknown };
  assert.equal(typeof error, "string"); assert.match(error as string, /^[a-z][a-z0-9-]*$/);
}

test("endpoint returns exact bound bodies for list, detail, and export", async () => {
  const listFixture = fixture({ list: [{ ...row, email: "hidden" }] });
  const listBody = accepted(await listFixture.endpoint(encrypted, { action: "list", query: "lap" }), [row]);
  for (const [key, value] of Object.entries({ organizationId: orgId, principalId: accountId, scopeRevision: revision, checkedAt,
    directorySyncedAt, canExport: true })) assert.equal(listBody[key as keyof DeviceSnapshot], value);
  assert.deepEqual(listFixture.calls, ["open", "self", "list:lap", "self", "close"]);
  assert.ok(!listFixture.calls.includes("exportRows"));
  assert.deepEqual(accepted(await fixture({ list: [] }).endpoint(encrypted, { action: "list", query: "" }), []).rows, []);
  const detail = fixture({ detail: { ...row, extra: "hidden" } });
  accepted(await detail.endpoint(encrypted, { action: "detail", id: row.id }), [row]);
  assert.ok(detail.calls.includes(`detail:${row.id}`));
  const exported = fixture({ exportRows: [row, row2] });
  assert.equal(accepted(await exported.endpoint(encrypted, { action: "export" }), [row, row2]).canExport, true);
  assert.ok(exported.calls.includes("exportRows"));
  const missing = fixture();
  denied(await missing.endpoint(encrypted, { action: "detail", id: "device-9" }), 404);
  assert.ok(missing.calls.includes("close"));
});
test("endpoint validates exact commands and encrypted requests", async () => {
  const invalid = fixture();
  for (const command of [null, undefined, [], {}, { action: "list" }, { action: "list", query: 1 }, { action: "list", query: "x".repeat(201) },
    { action: "list", query: "", extra: true }, { action: "detail" }, { action: "detail", id: "bad/id" },
    { action: "detail", id: row.id, query: "" }, { action: "export", query: "" }, { action: "delete" }])
    denied(await invalid.endpoint(encrypted, command), 400);
  assert.deepEqual(invalid.calls, []);
  const unencrypted = fixture();
  denied(await unencrypted.endpoint({ socket: { encrypted: false } }, { action: "list", query: "" }), 401);
  assert.deepEqual(unencrypted.calls, []);
});
test("endpoint derives export eligibility from the principal and requires device.read", async () => {
  const noExport: Review = { ...defaultReview, rows: [{ id: accountId, role: "admin", permissions: ["device.read"] },
    { id: "other", role: "admin", permissions: ["device.read", "export"] }] };
  const listFixture = fixture({ reviews: [noExport] });
  assert.equal(accepted(await listFixture.endpoint(encrypted, { action: "list", query: "" }), [row]).canExport, false);
  assert.ok(!listFixture.calls.includes("exportRows"));
  const explicit = fixture({ reviews: [noExport] });
  denied(await explicit.endpoint(encrypted, { action: "export" }), 403);
  assert.ok(!explicit.calls.includes("exportRows"));
  const noRead: Review = { ...defaultReview, rows: [{ id: accountId, role: "admin", permissions: ["export"] }] };
  const readFixture = fixture({ reviews: [noRead] });
  denied(await readFixture.endpoint(encrypted, { action: "list", query: "" }), 403);
  assert.ok(!readFixture.calls.some(call => call.startsWith("list:")));
  for (const role of ["viewer", "owner"]) {
    const deniedRole = fixture({ reviews: [{ ...defaultReview, rows: [{ id: accountId, role, permissions: ["device.read", "export"] }] }] });
    denied(await deniedRole.endpoint(encrypted, { action: "export" }), 403);
    assert.ok(!deniedRole.calls.includes("exportRows"));
  }
});
test("endpoint refreshes self and rejects changed bindings or revoked permissions", async () => {
  for (const review of [{ ...defaultReview, organizationId: "org-2" },
    { ...defaultReview, principalId: "account-2", rows: [{ ...defaultReview.rows[0]!, id: "account-2" }] },
    { ...defaultReview, scopeRevision: "scope-rev-2" }]) {
    const changed = fixture({ reviews: [defaultReview, review] });
    denied(await changed.endpoint(encrypted, { action: "list", query: "" }), 409);
    assert.deepEqual(changed.calls, ["open", "self", "list:", "self", "close"]);
  }
  const missingActor = fixture({ reviews: [defaultReview, { ...defaultReview, principalId: "account-2" }] });
  denied(await missingActor.endpoint(encrypted, { action: "list", query: "" }), 403);
  assert.deepEqual(missingActor.calls, ["open", "self", "list:", "self", "close"]);
  const revoked: Review = { ...defaultReview, rows: [{ ...defaultReview.rows[0]!, permissions: ["device.read"] }] };
  const permission = fixture({ reviews: [defaultReview, revoked] });
  denied(await permission.endpoint(encrypted, { action: "export" }), 403);
  assert.deepEqual(permission.calls, ["open", "self", "exportRows", "self", "close"]);
});
test("endpoint enforces freshness and rejects malformed or duplicate rows", async () => {
  for (const review of [{ ...defaultReview, directorySyncedAt: checkedAt - MAX_AGE - 1 },
    { ...defaultReview, checkedAt: 0 }, { ...defaultReview, directorySyncedAt: checkedAt + 1 }]) {
    const stale = fixture({ reviews: [review] });
    denied(await stale.endpoint(encrypted, { action: "list", query: "" }), 409);
    assert.ok(!stale.calls.some(call => call.startsWith("list:")));
  }
  accepted(await fixture({ reviews: [{ ...defaultReview, directorySyncedAt: checkedAt - MAX_AGE }] }).endpoint(encrypted, { action: "list", query: "" }), [row]);
  for (const rows of [null, {}, "rows", [row, { ...row }], [{ ...row, id: "bad/id" }], [{ ...row, name: " " }],
    [{ ...row, siteId: "bad/site" }], [{ ...row, groupId: "bad/id" }]]) {
    const malformed = fixture({ list: rows });
    denied(await malformed.endpoint(encrypted, { action: "list", query: "" }), 409);
    assert.ok(malformed.calls.includes("close"));
  }
});
