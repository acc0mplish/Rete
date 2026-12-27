import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { ManagementSession, OnboardingPage } from "../../src/components/management/contracts.ts";
import type * as OnboardingView from "../../src/components/management/OnboardingQueue.tsx";
import type * as OnboardingLoader from "../../src/components/management/useOnboardingQueue.ts";

let vite: ViteDevServer | undefined;
let OnboardingQueue: typeof OnboardingView.OnboardingQueue;
let scopeOnboardingPage: typeof OnboardingLoader.scopeOnboardingPage;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ OnboardingQueue } = await vite.ssrLoadModule("/src/components/management/OnboardingQueue.tsx"));
  ({ scopeOnboardingPage } = await vite.ssrLoadModule("/src/components/management/useOnboardingQueue.ts"));
});

after(async () => {
  await vite?.close();
});

const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "account", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00Z",
  scope: { sites: [{ id: "allowed", label: "사업장" }], groups: [], os: [] },
};
const planned = {
  id: "planned-20", name: "설치 예정 기기", siteId: "allowed",
  generation: null, stage: "planned", collectionOutage: false,
} as const;
const page: OnboardingPage = {
  scopeRevision: session.scopeRevision,
  total: 1,
  nextCursor: null,
  items: [planned],
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("onboarding is hidden without the adapter or organization administrator access", () => {
  const onAccessError = () => assert.fail("collapsed queue must not report an access error");
  const inventory = { listOnboarding: async () => assert.fail("collapsed queue must not request rows") };
  for (const props of [
    { inventory: {}, session },
    { inventory, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { inventory, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(OnboardingQueue, { ...props, onAccessError })), "");
  }
  const collapsed = renderToStaticMarkup(createElement(OnboardingQueue, { inventory, session, onAccessError }));
  assert.match(collapsed, /data-testid="onboarding-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /data-testid="onboarding-search"/);
});

test("onboarding rejects stale scopes and rows from removed sites", () => {
  assert.deepEqual(scopeOnboardingPage(page, session), { ok: true, data: page });
  assert.deepEqual(scopeOnboardingPage({ ...page, scopeRevision: "stale" }, session), unavailable);
  const outsideScope = { ...page, items: [{ ...planned, siteId: "removed" }] };
  assert.deepEqual(scopeOnboardingPage(outsideScope, session), unavailable);
});

test("onboarding validates empty pages and cursor consistency for 20 plus 1 rows", () => {
  const first = {
    ...page, total: 21, nextCursor: "second",
    items: Array.from({ length: 20 }, (_, index) => ({
      ...planned, id: `planned-${String(index).padStart(2, "0")}`,
    })),
  };
  const last = { ...page, total: 21 };
  const empty = { ...page, total: 0, items: [] };
  assert.ok(scopeOnboardingPage(first, session).ok);
  assert.ok(scopeOnboardingPage(last, session, [null, "second"]).ok);
  assert.ok(scopeOnboardingPage(empty, session).ok);
  assert.deepEqual(scopeOnboardingPage({ ...first, nextCursor: null }, session), unavailable);
  assert.deepEqual(scopeOnboardingPage(last, session), unavailable);
  assert.deepEqual(scopeOnboardingPage(empty, session, [null, "second"]), unavailable);
  assert.deepEqual(scopeOnboardingPage({ ...first, total: 41 }, session, [null, "second"]), unavailable);
  assert.deepEqual(scopeOnboardingPage({ ...last, nextCursor: "third" }, session, [null, "second"]), unavailable);
});
