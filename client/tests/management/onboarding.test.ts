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
let OnboardingCountSummary: typeof OnboardingView.OnboardingCountSummary;
let OnboardingAgeSummary: typeof OnboardingView.OnboardingAgeSummary;
let OnboardingWait: typeof OnboardingView.OnboardingWait;
let scopeOnboardingPage: typeof OnboardingLoader.scopeOnboardingPage;
let supportsOnboardingReview: typeof OnboardingLoader.supportsOnboardingReview;
let canReviewEnrollment: typeof OnboardingLoader.canReviewEnrollment;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ OnboardingQueue, OnboardingCountSummary, OnboardingAgeSummary, OnboardingWait } =
    await vite.ssrLoadModule("/src/components/management/OnboardingQueue.tsx"));
  ({ scopeOnboardingPage, supportsOnboardingReview, canReviewEnrollment } =
    await vite.ssrLoadModule("/src/components/management/useOnboardingQueue.ts"));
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
  assert.doesNotMatch(collapsed, /data-testid="onboarding-(search|age|wait|review)"/);
});

test("onboarding review filters require both capabilities and retain old-server detail access", () => {
  const inventory = { enrollmentReview: async () => assert.fail("capability checks must not load detail") };
  const legacy = { ...session, enrollmentReviewSupported: true } as const;
  const supported = { ...legacy, onboardingReviewSupported: true } as const;
  assert.equal(supportsOnboardingReview(inventory, legacy), false);
  assert.equal(canReviewEnrollment(inventory, legacy, planned), true);
  assert.equal(supportsOnboardingReview(inventory, supported), true);
  assert.equal(supportsOnboardingReview({}, supported), false);
  assert.equal(supportsOnboardingReview(inventory, { ...session, onboardingReviewSupported: true }), false);
  assert.equal(supportsOnboardingReview(inventory, {
    ...supported, principal: { ...supported.principal, role: "viewer" },
  }), false);
  assert.equal(supportsOnboardingReview(inventory, {
    ...supported, permissions: { ...supported.permissions, organization: false },
  }), false);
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

test("onboarding shows all count buckets even when the selected conditions return no rows", () => {
  const empty = {
    ...page, total: 0, items: [],
    counts: {
      planned: { outage: 0, unflagged: 2 },
      awaiting: { outage: 3, unflagged: 4 },
      suspended: { outage: 5, unflagged: 6 },
    },
  };
  const html = renderToStaticMarkup(createElement(OnboardingCountSummary, { page: empty }));
  assert.match(html, /data-testid="onboarding-counts"/);
  assert.match(html, /검색어·사업장 기준.*단계·수집 장애·경과 시간·사전 승인 상태 조건 적용 전/);
  assert.match(html, /장애 미지정은 정상 작동을 보증하지 않습니다/);
  assert.match(html, /설치 예정<\/strong><div>장애 지정 0대 · 장애 미지정 2대/);
  assert.match(html, /첫 보고 대기<\/strong><div>장애 지정 3대 · 장애 미지정 4대/);
  assert.match(html, /보고 정지<\/strong><div>장애 지정 5대 · 장애 미지정 6대/);
  assert.equal(renderToStaticMarkup(createElement(OnboardingCountSummary, { page: null })), "");
});

test("onboarding renders event ages and unknown evidence against the server snapshot", () => {
  const asOf = "2025-01-02T20:04:00.000Z";
  const recordedAt = "2025-01-01T00:00:00.000Z";
  const summary = renderToStaticMarkup(createElement(OnboardingAgeSummary, { asOf }));
  assert.ok(summary.includes(`서버 기준 시각 <time class="onboarding-time" dateTime="${asOf}">2025년 1월 3일 05:04 KST</time>`));
  assert.match(summary, /24시간은 조회 기준/);
  assert.match(summary, /연결 장애나 등록 실패.*보고 정지 시간도 차감하지 않습니다/);
  for (const [kind, label] of [
    ["registered", "등록"], ["moved", "이동"], ["replaced", "교체"], ["reactivated", "재활성"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(OnboardingWait, { asOf, since: { kind, recordedAt } }));
    assert.ok(html.includes(`data-testid="onboarding-wait">현재 ${label} 시각 <time class="onboarding-time" dateTime="${recordedAt}">2025년 1월 1일 09:00 KST</time>`));
    assert.ok(html.includes("경과 <span>1일</span> <span>20시간</span> <span>4분</span>"));
  }
  const unknown = renderToStaticMarkup(createElement(OnboardingWait, { asOf, since: null }));
  assert.match(unknown, /data-testid="onboarding-wait">시각 근거 미확인/);
});

test("onboarding validates three pages and keeps the summary when returning to an earlier page", () => {
  const items = Array.from({ length: 41 }, (_, index) => ({ ...planned, id: `planned-${index}` }));
  const counts = {
    planned: { outage: 0, unflagged: 41 },
    awaiting: { outage: 0, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  };
  const first = { ...page, total: 41, counts, items: items.slice(0, 20), nextCursor: "second" };
  const second = { ...first, items: items.slice(20, 40), nextCursor: "third" };
  const third = { ...first, items: items.slice(40), nextCursor: null };
  const summary = renderToStaticMarkup(createElement(OnboardingCountSummary, { page: first }));
  for (const [candidate, cursors] of [
    [first, [null]],
    [second, [null, "second"]],
    [third, [null, "second", "third"]],
    [second, [null, "second"]],
  ] as const) {
    assert.deepEqual(scopeOnboardingPage(candidate, session, cursors), { ok: true, data: candidate });
    assert.equal(renderToStaticMarkup(createElement(OnboardingCountSummary, { page: candidate })), summary);
  }
  assert.deepEqual([first, second, third].flatMap(candidate => candidate.items), items);
  assert.deepEqual(scopeOnboardingPage({ ...second, nextCursor: "second" }, session, [null, "second"]), unavailable);
});
