import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  GroupRecoveriesPage, OrganizationViewProps,
} from "../../src/components/management/contracts.ts";
import type * as RecoveriesView from "../../src/components/management/GroupRecoveries.tsx";
import type * as NextStepsView from "../../src/components/management/RecoveryNextSteps.tsx";

let vite: ViteDevServer | undefined;
let view: typeof RecoveriesView;
let nextStepsView: typeof NextStepsView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupRecoveries.tsx") as typeof RecoveriesView;
  nextStepsView = await vite.ssrLoadModule("/src/components/management/RecoveryNextSteps.tsx") as typeof NextStepsView;
});
after(async () => { await vite?.close(); });

const siteId = "서울 사업장";
const groupId = "a".repeat(64);
const firstAt = "2026-12-28T00:00:00.000Z";
const confirmedAt = "2026-12-28T00:00:45.000Z";
const impact = { total: 43, normal: 30, delayed: 2, longUnreported: 3, never: 4, suspended: 1, pending: 3 };
const page: GroupRecoveriesPage = {
  siteId, groupId, scopeRevision: "revision", phase: "confirmed", device: null,
  asOf: "2026-12-28T00:01:00.000Z", from: "2026-12-27T00:01:00.000Z",
  collectionOutage: null, impact,
  counts: { observing: 3, confirmed: 27 },
  items: Array.from({ length: 20 }, (_, index) => ({
    id: `device-${index}`, generation: 1, lastReportAt: confirmedAt,
    recovery: { phase: "confirmed", previousAt: "2026-12-27T23:55:00.000Z", firstAt, confirmedAt },
  })),
};

const unexpected = () => assert.fail("rendering must not invoke an action");
const browse = /data-testid="group-recovery-browse-/;
const recount = /현재 상태를 다시 조회하므로 대수가 달라질 수 있습니다/g;
const suspendedButton = /<button\b[^>]*data-testid="group-recovery-browse-suspended"[^>]*>보고 정지 기기 보기 \(1대\)<\/button>/;
const clock = /data-testid="group-recovery-clock"/;
const breakdown = /<dl\b[^>]*data-testid="group-recovery-breakdown"[^>]*>(.*?)<\/dl>/s;

const emptyPage: GroupRecoveriesPage = {
  ...page, phase: null, counts: { observing: 0, confirmed: 0 }, items: [],
  impact: { ...impact, total: 30, delayed: 0, longUnreported: 0, never: 0, suspended: 0, pending: 0 },
};
const suspendedPage: GroupRecoveriesPage = {
  ...emptyPage, impact: { ...impact, total: 31, delayed: 0, longUnreported: 0, never: 0, pending: 0 },
};

function render(result: GroupRecoveriesPage, onBrowseClients?: OrganizationViewProps["onBrowseClients"]) {
  return renderToStaticMarkup(createElement(view.GroupRecoveriesResults, {
    page: result, onFollow: unexpected, onBrowseClients,
  }));
}

function nextSteps(html: string) {
  const start = html.indexOf('data-testid="group-recovery-next"');
  const impactStart = html.indexOf('data-testid="group-recovery-impact"');
  assert.ok(impactStart >= 0 && start > impactStart, "next steps follow current impact");
  const end = html.indexOf("첫 수신 조회 범위", start);
  assert.ok(end > start, "next steps precede the receipt history");
  return html.slice(start, end);
}

test("results distinguish current delays, first reports still due and hidden evidence for the selected phase", () => {
  const html = render(page, unexpected);
  const next = nextSteps(html);
  assert.match(next, /지연[^0-9]*5대/);
  assert.match(next, /최초 미보고[^0-9]*4대/);
  assert.match(next, /최근 24시간 수신 근거 27대 중 미표시 7대/);
  assert.equal([...next.matchAll(recount)].length, 1);
  assert.match(next, suspendedButton);
  assert.match(next, clock);
  assert.equal([...html.matchAll(/data-testid="group-recovery-row"/g)].length, 20);
  const buttons = [...next.matchAll(/<button\b([^>]*data-testid="group-recovery-browse-([^"]+)"[^>]*)>/g)];
  assert.deepEqual(buttons.map(button => button[2]).filter(status => status !== "suspended"),
    ["delayed", "long-unreported", "never-reported"]);
  assert.equal(buttons.filter(button => button[2] === "suspended").length, 1);
  for (const [, attributes] of buttons) {
    assert.match(attributes, /\btype="button"/);
    assert.match(attributes, /\bclass="[^"]*\borg-button\b/);
  }
});

test("suspended devices alone get a browse action and one recount notice", () => {
  const next = nextSteps(render(suspendedPage, unexpected));
  assert.match(next, /지연[^0-9]*0대/);
  assert.match(next, suspendedButton);
  assert.equal([...next.matchAll(/data-testid="group-recovery-browse-/g)].length, 1);
  assert.equal([...next.matchAll(recount)].length, 1);
  assert.doesNotMatch(next, clock);
});

test("pending receipts alone get clock guidance without a browse action or link", () => {
  const next = nextSteps(render({
    ...emptyPage,
    impact: { ...impact, total: 33, delayed: 0, longUnreported: 0, never: 0, suspended: 0 },
  }, unexpected));
  assert.match(next, /지연[^0-9]*0대/);
  assert.match(next, clock);
  for (const text of [/조회 시각/, /3대/, /서버 시각/, /수집 기록/, /재조회|다시 조회/]) {
    assert.match(next, text);
  }
  assert.doesNotMatch(next, /group-recovery-browse-|<a\b|대수가 달라질 수 있습니다/);
});

test("results keep guidance but omit browse actions without a callback", () => {
  const next = nextSteps(render(page));
  assert.match(next, /보고 정지/);
  assert.match(next, clock);
  assert.doesNotMatch(next, /group-recovery-browse-|대수가 달라질 수 있습니다/);
});

test("results omit browse actions when all targets are zero and retain first report actions", () => {
  const zero = nextSteps(render(emptyPage, unexpected));
  assert.doesNotMatch(zero, browse);
  assert.doesNotMatch(zero, clock);
  assert.equal([...zero.matchAll(recount)].length, 0);

  const onlyNever = nextSteps(render({
    ...emptyPage,
    impact: { ...impact, total: 34, delayed: 0, longUnreported: 0, suspended: 0, pending: 0 },
  }, unexpected));
  assert.deepEqual([...onlyNever.matchAll(/data-testid="group-recovery-browse-([^"]+)"/g)].map(match => match[1]),
    ["never-reported"]);
});

test("outage, device-specific and legacy results omit next steps", () => {
  for (const result of [
    { ...page, collectionOutage: { lastConfirmedAt: null }, impact: null, counts: { observing: 0, confirmed: 0 }, items: [] },
    { ...page, device: page.items[0].id, impact: undefined, counts: { observing: 0, confirmed: 1 }, items: page.items.slice(0, 1) },
    { ...page, impact: undefined },
  ]) {
    assert.doesNotMatch(render(result, unexpected), /data-testid="group-recovery-(next|browse-|clock)/);
  }
});

test("rendering results with browse actions issues no request", context => {
  const fetch = context.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected request during render");
  });
  assert.match(nextSteps(render(page, unexpected)), suspendedButton);
  assert.equal(fetch.mock.callCount(), 0);
});

function renderEvidence(result: GroupRecoveriesPage, onPhase?: (phase: GroupRecoveriesPage["phase"]) => void) {
  return renderToStaticMarkup(createElement(nextStepsView.RecoveryNextSteps, { page: result, onPhase }));
}

function phaseActions(html: string) {
  return [...html.matchAll(/<button\b([^>]*data-testid="group-recovery-show-([^"]+)"[^>]*)>([^<]*)<\/button>/g)]
    .map(([, attributes, action, label]) => {
      assert.match(attributes, /\btype="button"/);
      assert.match(attributes, /\bclass="[^"]*\borg-button\b/);
      return [action, label];
    });
}

test("recovery comparison uses group totals across phases and beyond the displayed rows", () => {
  const evidence = { ...page, counts: { observing: 3, confirmed: 22 } };
  for (const phase of [null, "observing", "confirmed"] as const) {
    const html = renderEvidence({ ...evidence, phase, items: phase === "confirmed" ? page.items : [] });
    const comparison = html.match(breakdown);
    assert.ok(comparison);
    const counts = [...comparison[1].matchAll(/<dd>(\d+)대<\/dd>/g)].map(match => Number(match[1]));
    assert.deepEqual(counts, [30, 3, 22, 5]);
    assert.deepEqual(phaseActions(html), []);
  }
});

test("recovery phase actions skip the current phase and zero counts but allow clearing an empty selection", () => {
  const cases: { result: GroupRecoveriesPage; expected: string[] }[] = [
    { result: { ...page, phase: null }, expected: ["confirmed", "observing"] },
    { result: { ...page, phase: "observing", items: [] }, expected: ["all", "confirmed"] },
    { result: page, expected: ["all", "observing"] },
    { result: { ...emptyPage, phase: "confirmed" }, expected: ["all"] },
    { result: emptyPage, expected: [] },
  ];
  for (const { result, expected } of cases) {
    const html = renderEvidence(result, unexpected);
    const actions = phaseActions(html);
    assert.deepEqual(actions.map(([action]) => action).sort(), expected);
    for (const [action, label] of actions) {
      if (action === "observing" || action === "confirmed") {
        assert.match(label, new RegExp(`\\b${result.counts[action]}대`));
      }
    }
    if (actions.length > 0) assert.match(html, /재조회|다시 조회/);
  }
});

test("recovery comparison and phase actions are hidden for device, outage and missing impact", () => {
  for (const result of [
    { ...page, device: page.items[0].id, items: page.items.slice(0, 1) },
    { ...page, collectionOutage: { lastConfirmedAt: null }, items: [] },
    { ...page, impact: null },
    { ...page, impact: undefined },
  ]) {
    const html = renderEvidence(result, unexpected);
    assert.doesNotMatch(html, /data-testid="group-recovery-(breakdown|show-)/);
  }
});
