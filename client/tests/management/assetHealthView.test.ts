import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetHealth } from "../../src/components/management/assetHealth.ts";
import { REPORT_STATE_LABELS, type AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../../src/components/management/AssetHealthFilters.tsx");
let healthLabels: typeof import("../../src/components/management/assetHealth.ts").healthLabels;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssetHealthFilters.tsx") as typeof view;
  ({ healthLabels } = await vite.ssrLoadModule("/src/components/management/assetHealth.ts") as
    typeof import("../../src/components/management/assetHealth.ts"));
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-29T00:00:00.000Z";
const siteId = '서울<&"1';
const escapedSiteId = "서울&lt;&amp;&quot;1";
const sites = [
  { id: siteId, label: "서울 & 본사" },
  { id: "second", label: "서울 & 본사" },
  { id: "unused", label: "미포함 사업장" },
];
const active = {
  kind: "active",
  siteId,
  name: "설치본",
  generation: 3,
  event: "replaced",
  recordedAt: "2026-12-28T23:00:00.000Z",
  lastReportAt: asOf,
  suspended: false,
  collectionOutage: false,
  firstReceipt: null,
} satisfies AssetRecord;
const records: Record<AssetHealth, AssetRecord> = {
  normal: active,
  delayed: { ...active, lastReportAt: "2026-12-28T23:55:00.000Z" },
  "long-unreported": { ...active, lastReportAt: active.recordedAt },
  "never-reported": { ...active, lastReportAt: null },
  suspended: { ...active, suspended: true },
  outage: { ...active, collectionOutage: true },
  pending: { ...active, lastReportAt: "2026-12-29T00:01:00.000Z" },
  inactive: { kind: "planned", siteId, name: "등록 예정" },
};
const rows: AssetReadRow[] = [...Object.values(records), { ...active, siteId: "second" }]
  .map((record, index) => ({ id: `asset-${index}`, record, expected: 3, asOf }));

function render(
  site: string,
  health: AssetHealth | "all",
  inputRows: readonly AssetReadRow[] = rows,
  age?: "all" | "under-hour" | "under-day" | "day-plus",
): string {
  const ageProps = age === undefined ? {} : {
    age,
    onAge: () => assert.fail("onAge called during render"),
  };
  return renderToStaticMarkup(createElement(view.AssetHealthFilters, {
    ...ageProps,
    rows: inputRows, sites, site, health,
    onSite: () => assert.fail("onSite called during render"),
    onHealth: () => assert.fail("onHealth called during render"),
  }));
}

function options(html: string, testId: string) {
  const select = html.match(new RegExp(`<select\\b[^>]*data-testid="${testId}"[^>]*>(.*?)</select>`));
  assert.ok(select, testId);
  return Array.from(select[1].matchAll(/<option\b([^>]*)>(.*?)<\/option>/g), ([, attrs, label]) => ({
    value: attrs.match(/\bvalue="([^"]*)"/)?.[1],
    selected: /\bselected(?:=""|\s|$)/.test(attrs),
    label,
  }));
}

test("renders represented sites with escaped IDs and all eight Korean health labels", () => {
  const html = render(siteId, "delayed");
  const siteOptions = options(html, "asset-batch-site");
  assert.deepEqual(siteOptions.map(({ value }) => value).sort(), ["", escapedSiteId, "second"].sort());
  assert.deepEqual(siteOptions.filter(({ selected }) => selected).map(({ value }) => value), [escapedSiteId]);
  for (const value of [escapedSiteId, "second"]) {
    const label = siteOptions.find((option) => option.value === value)?.label ?? "";
    assert.ok(label.includes("서울 &amp; 본사"));
    assert.ok(label.includes(value));
  }

  const healthOptions = options(html, "asset-batch-health");
  assert.deepEqual(healthOptions.map(({ value }) => value).sort(), ["all", ...Object.keys(records)].sort());
  assert.deepEqual(healthOptions.filter(({ selected }) => selected).map(({ value }) => value), ["delayed"]);
  for (const [value, label] of Object.entries(healthLabels)) {
    assert.match(label, /[가-힣]/);
    assert.equal(healthOptions.find((option) => option.value === value)?.label, label);
  }
  for (const [value, label] of Object.entries(REPORT_STATE_LABELS)) {
    assert.equal(healthOptions.find((option) => option.value === value)?.label, label);
  }
});

test("summarizes every status for the selected site independently of the health filter", () => {
  for (const [site, health, normalCount] of [["", "all", 2], [siteId, "delayed", 1], ["second", "outage", 1]] as const) {
    const html = render(site, health);
    const summary = html.split('data-testid="asset-batch-health-summary"')[1];
    assert.ok(summary);
    const summaryText = summary.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    for (const [value, label] of Object.entries(healthLabels)) {
      const count = value === "normal" ? normalCount : site === "second" ? 0 : 1;
      assert.match(summaryText, new RegExp(`${label}\\s*${count}(?!\\d)`));
    }
  }
});

const ageRows: AssetReadRow[] = [
  ...rows,
  ...[
    { ...active, lastReportAt: "2026-12-28T23:30:00.000Z" },
    { ...active, siteId: "second", lastReportAt: "2026-12-27T23:00:00.000Z" },
    { ...active, siteId: "second", lastReportAt: "2026-12-27T22:00:00.000Z" },
    { ...active, suspended: true, lastReportAt: "2026-12-27T21:00:00.000Z" },
  ].map((record, index) => ({ id: `age-asset-${index}`, record, expected: 3, asOf })),
];

test("shows report age only for long-unreported health and defaults to all with legacy props", () => {
  const html = render("", "long-unreported", ageRows);
  const ageOptions = options(html, "asset-batch-age");
  assert.deepEqual(ageOptions.filter(({ selected }) => selected).map(({ value }) => value), ["all"]);
  assert.match(html, /<label\b[^>]*>\s*마지막 수신 후 경과\s*<select\b[^>]*data-testid="asset-batch-age"/);
  const copy = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(copy, /행별 조회 기준 시각/);
  assert.match(copy, /실시간[^.!?]*(?:아닙니다|아니며|판단할 수 없|뜻하지 않|의미하지 않)/);
  assert.match(copy, /장애 원인[^.!?]*(?:아닙니다|아니며|판단할 수 없|뜻하지 않|의미하지 않|단정할 수 없|알 수 없)/);

  for (const health of ["all", ...Object.keys(records)] as (AssetHealth | "all")[]) {
    if (health === "long-unreported") continue;
    assert.doesNotMatch(render("", health, ageRows, "day-plus"), /data-testid="asset-batch-age"/, health);
  }
});

test("shows report age counts for the selected site independently of the selected age", () => {
  for (const [site, counts] of [
    ["", [4, 1, 1, 2]],
    [siteId, [2, 1, 1, 0]],
    ["second", [2, 0, 0, 2]],
  ] as const) {
    const ageOptions = options(render(site, "long-unreported", ageRows, "under-day"), "asset-batch-age");
    assert.deepEqual(ageOptions, [
      { value: "all", selected: false, label: `전체 (${counts[0]}건)` },
      { value: "under-hour", selected: false, label: `15분 초과 1시간 미만 (${counts[1]}건)` },
      { value: "under-day", selected: true, label: `1시간 이상 24시간 미만 (${counts[2]}건)` },
      { value: "day-plus", selected: false, label: `24시간 이상 (${counts[3]}건)` },
    ]);
  }
});
