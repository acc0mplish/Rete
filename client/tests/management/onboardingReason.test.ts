import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import type { ManagementSession, OnboardingPage } from "../../src/components/management/contracts.ts";
import type * as OnboardingLoader from "../../src/components/management/useOnboardingQueue.ts";

let vite: ViteDevServer | undefined;
let scopeOnboardingPage: typeof OnboardingLoader.scopeOnboardingPage;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ scopeOnboardingPage } = await vite.ssrLoadModule(
    "/src/components/management/useOnboardingQueue.ts",
  ) as typeof OnboardingLoader);
});

after(async () => {
  await vite?.close();
});

const legacySession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00Z",
  scope: { sites: [{ id: "site", label: "사업장" }], groups: [], os: [] },
  onboardingExceptionSupported: true,
  enrollmentExceptionSupported: true,
} as const satisfies ManagementSession;
const session = { ...legacySession, onboardingReasonSupported: true } as const satisfies ManagementSession;
const item = {
  id: "planned-1", name: "설치 예정 기기", siteId: "site",
  generation: null, stage: "planned", collectionOutage: false,
} as const;
const configured = {
  ...item, exception: { reason: "identity", retry: "blocked", ownerId: "admin", mine: true },
} as const;
const legacyPage: OnboardingPage = {
  scopeRevision: session.scopeRevision,
  total: 1,
  nextCursor: null,
  items: [configured],
  exceptionCounts: { none: 0, blocked: 1, ready: 0, scheduled: 0, mine: 1 },
};
const page = { ...legacyPage, reason: "identity" } as const satisfies OnboardingPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("scoped onboarding accepts matching reason and preserves an old server's exception queue", () => {
  assert.deepEqual(scopeOnboardingPage(page, session, [null], "mine", "identity"), { ok: true, data: page });
  assert.deepEqual(scopeOnboardingPage(legacyPage, legacySession, [null], "mine"), {
    ok: true, data: legacyPage,
  });
  const empty = {
    ...page, total: 0, items: [],
    exceptionCounts: { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 },
  };
  assert.deepEqual(scopeOnboardingPage(empty, session, [null], "mine", "identity"), { ok: true, data: empty });
});

test("scoped onboarding rejects exception queues without enrollment exception support", () => {
  const { enrollmentExceptionSupported: _enrollmentSupport, ...candidate } = legacySession;
  assert.deepEqual(scopeOnboardingPage(legacyPage, candidate, [null], "mine"), unavailable);
});

test("scoped onboarding rejects reason requests without both capabilities and administrator scope", () => {
  const { onboardingExceptionSupported: _exceptionSupport, ...reasonOnly } = session;
  for (const candidate of [
    legacySession,
    reasonOnly,
    { ...session, principal: { ...session.principal, role: "viewer" as const } },
    { ...session, permissions: { ...session.permissions, organization: false } },
  ]) {
    assert.deepEqual(scopeOnboardingPage(page, candidate, [null], "mine", "identity"), unavailable);
  }
  assert.deepEqual(scopeOnboardingPage(page, session, [null], undefined, "identity"), unavailable);
  assert.deepEqual(scopeOnboardingPage(page, session, [null], "none", "identity"), unavailable);
});

test("scoped onboarding rejects missing, unsolicited and mismatched reasons", () => {
  assert.deepEqual(scopeOnboardingPage(page, session, [null], "mine"), unavailable);
  for (const candidate of [
    legacyPage,
    { ...page, reason: "other" as const },
    { ...page, items: [item] },
    { ...page, items: [{ ...item, exception: null }] },
    { ...page, items: [{ ...configured, exception: { ...configured.exception, reason: "other" as const } }] },
  ]) {
    assert.deepEqual(scopeOnboardingPage(candidate, session, [null], "mine", "identity"), unavailable);
  }
});
