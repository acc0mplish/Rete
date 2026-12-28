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
let RetiredList: typeof RetiredView.RetiredList;
let RetiredHistory: typeof RetiredView.RetiredHistory;
let buildRetiredFilters: typeof RetiredLoader.buildRetiredFilters;
let scopeRetiredPage: typeof RetiredLoader.scopeRetiredPage;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RetiredInventory, RetiredList, RetiredHistory } =
    await vite.ssrLoadModule("/src/components/management/RetiredInventory.tsx"));
  ({ buildRetiredFilters, scopeRetiredPage } =
    await vite.ssrLoadModule("/src/components/management/useRetiredInventory.ts"));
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

test("retired form presents date inputs, filter semantics and applied conditions", () => {
  const html = renderToStaticMarkup(createElement(RetiredList, {
    session,
    inventory: { listRetired: async () => assert.fail("SSR must not query") },
    onAccessError: () => assert.fail("SSR must not report an access error"),
  }));
  assert.match(html, /<input[^>]*type="date"[^>]*data-testid="retired-from"/);
  assert.match(html, /<input[^>]*type="date"[^>]*data-testid="retired-to"/);
  assert.match(html, /UTC\+09:00.*시작일과 종료일을 모두 포함.*등록 이력/);
  assert.match(html, /data-testid="retired-applied">.*시작일 제한 없음.*종료일 제한 없음/);
});

test("retired drafts omit blank dates and block invalid ranges before applying", () => {
  assert.deepEqual(buildRetiredFilters("", "", "", ""), { q: "", site: null });
  assert.deepEqual(buildRetiredFilters("device", "allowed", "2024-02-29", ""), {
    q: "device", site: "allowed", retiredFrom: "2024-02-29",
  });
  assert.deepEqual(buildRetiredFilters("", "", "", "2026-12-27"), {
    q: "", site: null, retiredTo: "2026-12-27",
  });
  assert.ok(buildRetiredFilters("", "", "2024-02-29", "2024-02-29"));
  assert.equal(buildRetiredFilters("", "", "2025-02-29", ""), null);
  assert.equal(buildRetiredFilters("", "", " ", ""), null);
  assert.equal(buildRetiredFilters("", "", "2026-12-28", "2026-12-27"), null);
});

test("retired drafts combine a generation with inclusive KST dates", () => {
  assert.deepEqual(buildRetiredFilters("device", "allowed", "2024-02-29", "2024-02-29", "2"), {
    q: "device", site: "allowed", retiredFrom: "2024-02-29", retiredTo: "2024-02-29", generation: 2,
  });
  assert.equal(buildRetiredFilters("", "", "2025-02-29", "", "2"), null);
  assert.equal(buildRetiredFilters("", "", "2026-12-28", "2026-12-27", "2"), null);
});

test("retired drafts accept safe generation boundaries and omit an empty generation", () => {
  for (const generation of [1, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(buildRetiredFilters("", "", "", "", String(generation)), {
      q: "", site: null, generation,
    });
  }
  const expected = { q: "device", site: "allowed", retiredTo: "2026-12-27" };
  assert.deepEqual(buildRetiredFilters("device", "allowed", "", "2026-12-27"), expected);
  assert.deepEqual(buildRetiredFilters("device", "allowed", "", "2026-12-27", ""), expected);
});

test("retired drafts block malformed and unsafe generations", () => {
  for (const generation of ["0", "01", "-1", "+1", "1.0", "1e2", "0x2", "1,2", " ", " 1", "1\n", "１", "9007199254740992"]) {
    assert.equal(buildRetiredFilters("device", "allowed", "2024-02-29", "", generation), null,
      `generation ${JSON.stringify(generation)}`);
  }
});

test("retired history and generation comparison both use fixed UTC+09:00", () => {
  const row = page.items[0]!;
  const recordedAt = "1988-07-01T14:30:00Z";
  const html = renderToStaticMarkup(createElement(RetiredHistory, {
    row: { ...row, events: [{ kind: "retired", generation: 2, siteId: "allowed", recordedAt }] },
    sites: new Map([["allowed", "사업장"]]),
  }));
  const dates = Array.from(html.matchAll(/<time dateTime="1988-07-01T14:30:00Z">([^<]+)<\/time>/g),
    match => match[1]);
  assert.deepEqual(dates, ["88. 7. 1. 오후 11:30:00", "88. 7. 1. 오후 11:30:00"]);
});

test("generation comparison uses fixed UTC+09:00 only for retired installations", async () => {
  const { GenerationComparison } = await vite!.ssrLoadModule("/src/components/management/GenerationComparison.tsx");
  const events = page.items[0]!.events.map(event => ({ ...event, recordedAt: "1988-07-01T14:30:00Z" }));
  const times = (retired?: boolean) => {
    const html = renderToStaticMarkup(createElement(GenerationComparison, { generation: 2, events, retired }));
    return Array.from(html.matchAll(/<time [^>]*>([^<]+)<\/time>/g), match => match[1]);
  };
  assert.deepEqual(times(), ["88. 7. 2. 오전 12:30:00", "88. 7. 2. 오전 12:30:00"]);
  assert.deepEqual(times(true), ["88. 7. 1. 오후 11:30:00", "88. 7. 1. 오후 11:30:00"]);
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
