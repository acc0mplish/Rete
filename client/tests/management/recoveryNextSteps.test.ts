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

let vite: ViteDevServer | undefined;
let view: typeof RecoveriesView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupRecoveries.tsx") as typeof RecoveriesView;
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
function render(result: GroupRecoveriesPage, onBrowseClients?: OrganizationViewProps["onBrowseClients"]) {
  return renderToStaticMarkup(createElement(view.GroupRecoveriesResults, {
    page: result, onFollow: unexpected, onBrowseClients,
  }));
}

function nextSteps(html: string) {
  const start = html.indexOf('data-testid="group-recovery-next"');
  assert.ok(start > html.indexOf('data-testid="group-recovery-impact"'), "next steps follow current impact");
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
  assert.match(next, /현재 상태를 다시 조회하므로 대수가 달라질 수 있습니다/);
  assert.equal([...html.matchAll(/data-testid="group-recovery-row"/g)].length, 20);
  const buttons = [...next.matchAll(/<button\b([^>]*data-testid="group-recovery-browse-([^"]+)"[^>]*)>/g)];
  assert.deepEqual(buttons.map(button => button[2]), ["delayed", "long-unreported", "never-reported"]);
  for (const [, attributes] of buttons) {
    assert.match(attributes, /\btype="button"/);
    assert.match(attributes, /\bclass="[^"]*\borg-button\b/);
  }
});

test("results omit browse actions without a callback or when all current targets are zero", () => {
  assert.doesNotMatch(nextSteps(render(page)), /group-recovery-browse-|대수가 달라질 수 있습니다/);
  const emptyPage: GroupRecoveriesPage = {
    ...page, phase: null, counts: { observing: 0, confirmed: 0 }, items: [],
  };
  const zero = nextSteps(render({
    ...emptyPage,
    impact: { ...impact, total: 34, delayed: 0, longUnreported: 0, never: 0 },
  }, unexpected));
  assert.doesNotMatch(zero, browse);

  const onlyNever = nextSteps(render({
    ...emptyPage,
    impact: { ...impact, total: 38, delayed: 0, longUnreported: 0 },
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
    assert.doesNotMatch(render(result, unexpected), /data-testid="group-recovery-(next|browse-)/);
  }
});

test("rendering results with browse actions issues no request", context => {
  const fetch = context.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected request during render");
  });
  assert.match(nextSteps(render(page, unexpected)), browse);
  assert.equal(fetch.mock.callCount(), 0);
});
