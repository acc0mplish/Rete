import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readOrganizationAccess } from "../../management/organizationAccess.ts";
import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

type OrganizationAccessModule = typeof import("../../src/components/management/OrganizationAccess.tsx");

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let OrganizationAccessProvider: OrganizationAccessModule["OrganizationAccessProvider"];
let OrganizationAccess: OrganizationAccessModule["OrganizationAccess"];

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    oxc: { jsx: { runtime: "automatic" } },
  });
  const component: OrganizationAccessModule = await vite.ssrLoadModule(
    "/src/components/management/OrganizationAccess.tsx",
  );
  OrganizationAccessProvider = component.OrganizationAccessProvider;
  OrganizationAccess = component.OrganizationAccess;
});

after(async () => { await vite?.close(); });

const LIMIT = 5 * 60 * 1000;
const checkedAt = 1_800_000_000_000;
const directorySyncedAt = checkedAt - 60_000;
const now = checkedAt + 60_000;
const session: ManagementSession = {
  organization: { id: "org-1", label: "Synthetic Org" },
  principal: { id: "account-1", label: "Synthetic Admin", role: "admin" },
  permissions: { clients: true, organization: true },
  scopeRevision: "scope-rev-1",
  syncedAt: "2026-12-30T00:00:00.000Z",
  scope: { sites: [], groups: [], os: [] },
};
const row = {
  id: "member-1", label: "Synthetic Member", role: "viewer",
  siteCount: 1, groupCount: 2, permissions: ["member.read"],
};

function sample(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: session.organization.id, principalId: session.principal.id,
    scopeRevision: session.scopeRevision, checkedAt, directorySyncedAt, rows: [row],
    ...overrides,
  };
}

function freshSample() {
  const time = Date.now();
  return sample({ checkedAt: time - 100, directorySyncedAt: time - 5_000 });
}

function render(value: unknown, current: ManagementSession = session, language: "ko" | "en" = "en") {
  return renderToStaticMarkup(createElement(OrganizationAccessProvider, {
    value,
    children: createElement(OrganizationAccess, { session: current, language }),
  }));
}

test("renders nothing without a provider or review", () => {
  assert.equal(renderToStaticMarkup(createElement(OrganizationAccess, { session })), "");
  assert.equal(render(null), "");
});

test("accepts a fresh normalized review bound to the authenticated admin session", () => {
  assert.ok(readOrganizationAccess(sample(), session, now));
});

test("rejects missing grants, revoked admin, and changed review bindings", () => {
  const revoked: ManagementSession[] = [
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, principal: { ...session.principal, role: "Admin" } },
    { ...session, organization: { ...session.organization, id: "" } },
    { ...session, principal: { ...session.principal, id: "" } },
  ];
  for (const current of revoked) assert.equal(readOrganizationAccess(sample(), current, now), null);

  const switched: Array<[unknown, ManagementSession]> = [
    [sample({ organizationId: "org-2" }), session],
    [sample({ principalId: "account-2" }), session],
    [sample({ scopeRevision: "scope-rev-2" }), session],
    [sample({ scopeRevision: "" }), session],
    [sample({ scopeRevision: " " }), session],
    [sample(), { ...session, organization: { ...session.organization, id: "org-2" } }],
    [sample(), { ...session, principal: { ...session.principal, id: "account-2" } }],
    [sample(), { ...session, scopeRevision: "scope-rev-2" }],
  ];
  for (const [value, current] of switched) assert.equal(readOrganizationAccess(value, current, now), null);
});

test("rejects invalid timestamps and future checks", () => {
  for (const change of [
    { checkedAt: 0 }, { checkedAt: -1 }, { checkedAt: 1.5 }, { checkedAt: Number.NaN },
    { checkedAt: Number.POSITIVE_INFINITY }, { checkedAt: `${checkedAt}` },
    { directorySyncedAt: 0 }, { directorySyncedAt: -1 }, { directorySyncedAt: 2.5 },
    { directorySyncedAt: Number.NaN }, { directorySyncedAt: `${directorySyncedAt}` },
    { directorySyncedAt: checkedAt + 1 }, { checkedAt: now + 1 },
  ]) assert.equal(readOrganizationAccess(sample(change), session, now), null);
  for (const at of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, `${now}`]) {
    assert.equal(readOrganizationAccess(sample(), session, at as number), null);
  }
});

test("rejects duplicate, oversized, unknown-permission, malformed, and extra fields", () => {
  const many = Array.from({ length: 201 }, (_, index) => ({ ...row, id: `member-${index + 1}` }));
  assert.ok(readOrganizationAccess(sample({ rows: many.slice(0, 200) }), session, now));
  for (const value of [
    sample({ rows: [row, { ...row }] }),
    sample({ rows: [{ ...row, permissions: ["member.read", "member.read"] }] }),
    sample({ rows: many }),
    sample({ rows: [{ ...row, permissions: ["member.execute"] }] }),
    sample({ rows: [{ ...row, permissions: ["member.read", 1] }] }),
    sample({ rows: [{ ...row, role: "owner" }] }),
    sample({ rows: [{ ...row, siteCount: -1 }] }),
    sample({ rows: [{ ...row, groupCount: 1.5 }] }),
    sample({ rows: [{ ...row, token: "synthetic-token" }] }),
    sample({ authFailure: { status: 401 } }),
    sample({ secret: "synthetic-secret" }),
    sample({ email: "synthetic", address: "synthetic" }),
    sample({ directoryRevision: "scope-rev-1" }),
    null, undefined, [], "snapshot", {}, new Date(checkedAt),
  ]) assert.equal(readOrganizationAccess(value, session, now), null);
});

test("renders the root review and fresh rows for an authorized admin", () => {
  const html = render(freshSample());
  assert.match(html, /data-testid="organization-access"/);
  assert.match(html, /data-state="fresh"/);
  assert.match(html, /Synthetic Member/);
  assert.match(html, /data-testid="organization-access-row"/);
});

test("hides rows when grants, role, login, organization, or revision no longer bind", () => {
  const fresh = freshSample();
  const sessions: ManagementSession[] = [
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, principal: { ...session.principal, id: "account-2" } },
    { ...session, organization: { ...session.organization, id: "org-2" } },
    { ...session, scopeRevision: "scope-rev-2" },
  ];
  for (const current of sessions) {
    const html = render(fresh, current);
    assert.doesNotMatch(html, /Synthetic Member/);
    assert.doesNotMatch(html, /data-testid="organization-access-row"/);
  }
});

test("rejects malformed or oversized review input before rendering rows", () => {
  const fresh = freshSample();
  const many = Array.from({ length: 201 }, (_, index) => ({ ...row, id: `member-${index + 1}` }));
  for (const value of [
    sample({ ...fresh, rows: many }),
    sample({ ...fresh, rows: [row, { ...row }] }),
    sample({ ...fresh, rows: [{ ...row, permissions: ["member.unknown"] }] }),
    sample({ ...fresh, secret: "synthetic-secret" }),
    sample({ ...fresh, checkedAt: 0 }),
    sample({ ...fresh, directorySyncedAt: fresh.checkedAt + 1 }),
    null, undefined, [], "snapshot",
  ]) {
    const html = render(value);
    assert.doesNotMatch(html, /Synthetic Member/);
    assert.doesNotMatch(html, /data-testid="organization-access-row"/);
  }
});

test("does not advertise privileged actions when directory sync exceeds five minutes", () => {
  const renderNow = Date.now();
  const html = render(sample({
    checkedAt: renderNow - 1_000,
    directorySyncedAt: renderNow - LIMIT - 10_000,
  }));
  assert.match(html, /data-testid="organization-access"/);
  assert.match(html, /data-state="stale"/);
  assert.match(html, /data-testid="organization-access-actions"[^>]*>[^<]*unavailable/i);
  assert.doesNotMatch(html, /<button\b/);
});

test("hides rows when the review check itself exceeds five minutes", () => {
  const renderNow = Date.now();
  const old = renderNow - LIMIT - 10_000;
  const html = render(sample({ checkedAt: old, directorySyncedAt: old - 10_000 }));
  assert.match(html, /data-testid="organization-access"/);
  assert.match(html, /data-state="expired"/);
  assert.doesNotMatch(html, /Synthetic Member/);
  assert.doesNotMatch(html, /data-testid="organization-access-row"/);
});
