import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TrustRolloutPage, TrustRolloutRow } from "../src/components/management/trustRolloutTypes.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../src/components/management/TrustRolloutRows.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/TrustRolloutRows.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-29T00:00:00.000Z";
const zeroCounts = {
  target: 0,
  previous: 0,
  unexpected: 0,
  unreported: 0,
  stale: 0,
  suspended: 0,
  outage: 0,
};

function rows(...statuses: TrustRolloutRow["status"][]): TrustRolloutRow[] {
  return statuses.map((status, index) => ({
    id: `device-${index}`,
    site: "synthetic-site",
    generation: 1,
    status,
    receivedAt: status === "unreported" ? null : asOf,
  }));
}

const mixedPage: TrustRolloutPage = {
  scopeRevision: "synthetic-scope",
  asOf,
  revision: 3,
  counts: { target: 12, previous: 3, unexpected: 2, unreported: 1, stale: 2, suspended: 3, outage: 1 },
  total: 24,
  offset: 20,
  items: rows("target", "previous", "stale", "outage"),
};

function render(page: TrustRolloutPage): string {
  const html = renderToStaticMarkup(createElement(view.TrustRolloutResults, { page }));
  assert.doesNotMatch(html, /<(?:button|a|form|input|select|textarea)\b|\brole="(?:button|link)"/i);
  return html;
}

function assertSummary(html: string, expected: readonly string[]): string {
  const section = /<section\b[^>]*\sdata-testid="trust-rollout-summary"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  assert.ok(section, "expected the rollout summary");
  const summary = section[1].replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
  for (const label of expected) assert.ok(summary.includes(label), `missing summary text: ${label}`);
  return summary;
}

const mixedSummary = ["새 키 보고 12대", "추가 확인 12대", "이전 키 3대", "다른 키 2대", "보고 확인 필요 7대"];

test("mixed rollout summarizes all 24 devices while rendering a four-device page", () => {
  assertSummary(render(mixedPage), mixedSummary);
});

test("filtered rollout keeps organization totals when only three previous-key devices match", () => {
  const html = render({
    ...mixedPage,
    offset: 0,
    status: "previous",
    matched: 3,
    items: rows("previous", "previous", "previous"),
  });
  assert.match(html, /일치 3대/);
  assertSummary(html, mixedSummary);
});

test("rollout with no target reports counts all six devices for additional review", () => {
  assertSummary(render({
    ...mixedPage,
    counts: { ...zeroCounts, previous: 2, unexpected: 1, unreported: 3 },
    total: 6,
    offset: 0,
    items: rows("previous", "previous", "unexpected", "unreported", "unreported", "unreported"),
  }), ["새 키 보고 0대", "추가 확인 6대", "이전 키 2대", "다른 키 1대", "보고 확인 필요 3대"]);
});

test("rollout with all devices reporting the target shows zero additional review", () => {
  const summary = assertSummary(render({
    ...mixedPage,
    counts: { ...zeroCounts, target: 2 },
    total: 2,
    offset: 0,
    items: rows("target", "target"),
  }), ["새 키 보고 2대", "추가 확인 0대"]);
  assert.doesNotMatch(summary, /이전 키 \d+대|다른 키 \d+대|보고 확인 필요 \d+대/);
});

test("null revision hides the summary even when a nonzero aggregate is supplied", () => {
  const html = render({ ...mixedPage, revision: null });
  assert.match(html, /조직 신뢰 교체가 설정되지 않았습니다\./);
  assert.doesNotMatch(html, /data-testid="trust-rollout-summary"/);
});

test("configured rollout with zero registered devices hides the summary", () => {
  const html = render({ ...mixedPage, counts: zeroCounts, total: 0, offset: 0, items: [] });
  assert.match(html, /등록된 기기가 없습니다\./);
  assert.doesNotMatch(html, /data-testid="trust-rollout-summary"/);
});
