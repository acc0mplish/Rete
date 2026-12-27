import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { ManagementSession, RetiredPage } from "../../src/components/management/contracts.ts";
import type * as RetiredView from "../../src/components/management/RetiredInventory.tsx";
import type * as RetiredLoader from "../../src/components/management/useRetiredInventory.ts";

let vite: ViteDevServer | undefined;
let RetiredInventory: typeof RetiredView.RetiredInventory;
let scopeRetiredPage: typeof RetiredLoader.scopeRetiredPage;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RetiredInventory } = await vite.ssrLoadModule("/src/components/management/RetiredInventory.tsx"));
  ({ scopeRetiredPage } = await vite.ssrLoadModule("/src/components/management/useRetiredInventory.ts"));
});

after(async () => {
  await vite?.close();
});

const now = "2026-12-27T00:00:00Z";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "account", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: now,
  scope: { sites: [{ id: "allowed", label: "사업장" }], groups: [], os: [] },
};
const page: RetiredPage = {
  scopeRevision: session.scopeRevision,
  total: 1,
  nextCursor: null,
  items: [{
    id: "device",
    generation: 2,
    siteId: "allowed",
    retiredAt: now,
    events: [
      { kind: "retired", generation: 2, siteId: "allowed", recordedAt: now },
      { kind: "registered", generation: 1, siteId: "removed", recordedAt: now },
    ],
  }],
};

test("retired inventory starts collapsed when the adapter is missing", () => {
  const markup = renderToStaticMarkup(createElement(RetiredInventory, {
    session,
    inventory: {},
    onAccessError: () => assert.fail("missing adapter is not an access error"),
  }));
  assert.match(markup, /<button[^>]*data-testid="retired-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(markup, /data-testid="retired-search"/);
});

test("retired history excludes events from sites outside the session", () => {
  const scoped = scopeRetiredPage(page, session);
  assert.ok(scoped.ok);
  assert.deepEqual(scoped.data.items[0]?.events.map(event => event.siteId), ["allowed"]);
  assert.equal(page.items[0]?.events.length, 2);
});

test("retired page rejects a stale revision or a row outside the session", () => {
  assert.equal(scopeRetiredPage({ ...page, scopeRevision: "stale" }, session).ok, false);
  assert.equal(scopeRetiredPage(page, { ...session, scope: { ...session.scope, sites: [] } }).ok, false);
});

const full = Array.from({ length: 20 }, (_, index) => ({ ...page.items[0]!, id: `device-${index}` }));
const third = [null, "first", "second"];
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("retired pages allow an empty first page and exact partial or full final pages", () => {
  assert.ok(scopeRetiredPage({ ...page, total: 0, items: [] }, session).ok);
  assert.ok(scopeRetiredPage({ ...page, total: 41 }, session, third).ok);
  assert.ok(scopeRetiredPage({ ...page, total: 60, items: full }, session, third).ok);
});

test("retired pages reject exhausted offsets and incorrect remaining counts", () => {
  for (const data of [
    { ...page, total: 21 },
    { ...page, total: 40, items: [] },
    { ...page, total: 42 },
    { ...page, total: 41, items: full },
    { ...page, total: 61, nextCursor: "third" },
  ]) {
    assert.deepEqual(scopeRetiredPage(data, session, third), unavailable);
  }
});

test("retired pages require a fresh cursor exactly when more rows remain", () => {
  const data = { ...page, total: 80, items: full, nextCursor: "third" };
  assert.ok(scopeRetiredPage(data, session, third).ok);
  for (const nextCursor of [null, "", "first", "second"]) {
    assert.deepEqual(scopeRetiredPage({ ...data, nextCursor }, session, third), unavailable);
  }
  assert.deepEqual(scopeRetiredPage({ ...data, total: 60 }, session, third), unavailable);
});
