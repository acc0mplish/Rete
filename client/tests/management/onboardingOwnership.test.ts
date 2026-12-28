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
  onboardingReasonSupported: true,
} as const satisfies ManagementSession;
const session = { ...legacySession, onboardingOwnershipSupported: true } as const satisfies ManagementSession;
const row = {
  id: "pc_1", name: "PC", siteId: "site", generation: null, stage: "planned", collectionOutage: false,
  exception: { reason: "identity", retry: "blocked", ownerId: "admin", mine: true },
} as const;
const legacyPage = {
  scopeRevision: session.scopeRevision, total: 1, nextCursor: null, items: [row],
  reason: "identity",
  counts: {
    planned: { outage: 0, unflagged: 4 },
    awaiting: { outage: 0, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  },
  exceptionCounts: { none: 0, blocked: 1, ready: 1, scheduled: 0, mine: 1 },
} as const satisfies OnboardingPage;
const mine = {
  ...legacyPage, ownership: "mine", exceptionCounts: { ...legacyPage.exceptionCounts, mine: 2 },
} as const satisfies OnboardingPage;
const otherRow = { ...row, exception: { ...row.exception, ownerId: "other", mine: false } };
const others = {
  ...legacyPage, ownership: "others", items: [otherRow],
  exceptionCounts: { ...legacyPage.exceptionCounts, mine: 0 },
} as const satisfies OnboardingPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("scoped onboarding accepts both ownership values, including empty results and legacy mine", () => {
  const empty = {
    ...others, total: 0, items: [],
    exceptionCounts: { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 },
  };
  for (const page of [mine, others, empty]) {
    assert.deepEqual(scopeOnboardingPage(page, session, [null], "blocked", "identity", page.ownership), {
      ok: true, data: page,
    });
  }
  assert.deepEqual(scopeOnboardingPage(legacyPage, legacySession, [null], "mine", "identity"), {
    ok: true, data: legacyPage,
  });
});

test("scoped onboarding requires ownership support and an eligible exception filter", () => {
  const { onboardingExceptionSupported: _support, ...ownershipOnly } = session;
  for (const candidate of [legacySession, ownershipOnly]) {
    assert.deepEqual(scopeOnboardingPage(mine, candidate, [null], "blocked", "identity", "mine"), unavailable);
  }
  const { reason: _reason, ...ownershipPage } = mine;
  for (const exception of [undefined, "mine", "none"] as const) {
    assert.deepEqual(scopeOnboardingPage(ownershipPage, session, [null], exception, undefined, "mine"), unavailable);
  }
});

test("scoped onboarding rejects invalid ownership echoes, rows and counts", () => {
  assert.deepEqual(scopeOnboardingPage(mine, session, [null], "blocked", "identity"), unavailable);
  for (const candidate of [
    legacyPage,
    { ...mine, ownership: "others" as const },
    { ...mine, items: [{ ...row, exception: null }] },
    { ...mine, items: [otherRow] },
    { ...mine, items: [{ ...row, exception: { ...row.exception, ownerId: "other" } }] },
    { ...mine, exceptionCounts: { ...mine.exceptionCounts, none: 1 } },
    { ...mine, exceptionCounts: { ...mine.exceptionCounts, mine: 1 } },
  ]) {
    assert.deepEqual(scopeOnboardingPage(candidate, session, [null], "blocked", "identity", "mine"), unavailable);
  }
  const invalidOthers = { ...others, exceptionCounts: { ...others.exceptionCounts, mine: 1 } };
  assert.deepEqual(scopeOnboardingPage(invalidOthers, session, [null], "blocked", "identity", "others"), unavailable);
});
