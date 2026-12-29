import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { RetiredInstallation } from "../../src/components/management/contracts.ts";
import type * as RetiredView from "../../src/components/management/RetiredInventory.tsx";

let vite: ViteDevServer | undefined;
let RetiredHistory: typeof RetiredView.RetiredHistory;
let filterRetiredEvents: typeof RetiredView.filterRetiredEvents;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RetiredHistory, filterRetiredEvents } =
    await vite.ssrLoadModule("/src/components/management/RetiredInventory.tsx"));
});

after(async () => {
  await vite?.close();
});

const siteId = "site-1";
const retiredAt = "2026-12-27T00:00:00Z";
const row: RetiredInstallation = {
  id: "device-1", siteId, retiredAt, generation: 5,
  events: [
    { kind: "retired", generation: 5, siteId, recordedAt: retiredAt },
    { kind: "replaced", generation: 3, siteId, recordedAt: retiredAt },
    { kind: "moved", generation: 5, siteId, recordedAt: retiredAt },
    { kind: "registered", generation: 1, siteId, recordedAt: retiredAt },
  ],
};
const sites = new Map([[siteId, "서울 사업장"]]);

test("retired generation filters preserve server order and include all older generations", () => {
  assert.deepEqual(filterRetiredEvents(row, "all"), row.events);
  assert.deepEqual(filterRetiredEvents(row, "current").map(event => event.kind), ["retired", "moved"]);
  assert.deepEqual(filterRetiredEvents(row, "older").map(event => event.generation), [3, 1]);
  assert.deepEqual(filterRetiredEvents({ ...row, events: row.events.slice(0, 1) }, "older"), []);
});

test("expanded retired history defaults to all and keeps comparison outside the timeline", () => {
  const html = renderToStaticMarkup(createElement(RetiredHistory, { row, sites }));
  assert.match(html, /data-testid="generation-comparison"/);
  assert.match(html, /<select[^>]*data-testid="retired-generation-filter"[^>]*>/);
  assert.match(html, /<option value="all" selected="">전체<\/option>/);
  assert.match(html, /<option value="current">퇴역 세대<\/option>/);
  assert.match(html, /<option value="older">이전 세대들<\/option>/);
  assert.match(html, /등록 이력 4건 표시/);
  const timeline = html.match(/<ol>.*?<\/ol>/)?.[0];
  assert.ok(timeline);
  assert.ok(html.indexOf('data-testid="generation-comparison"') < html.indexOf(timeline));
  assert.equal(html.match(/<li>/g)?.length, 4);
  assert.deepEqual([...timeline.matchAll(/<li>([^·]+) ·/g)].map(match => match[1]),
    ["퇴역", "교체", "이동", "등록"]);
});

test("retired comparison lists distinct older generations in descending order and defaults to the highest", () => {
  const [reference, previous, , oldest] = row.events;
  const events = [
    reference,
    oldest,
    { ...previous, siteId: "previous-first" },
    { ...previous, siteId: "previous-later" },
  ];
  const html = renderToStaticMarkup(createElement(RetiredHistory, {
    row: { ...row, events }, sites,
  }));

  const comparison = html.match(/<section\b[^>]*data-testid="generation-comparison"[^>]*>.*?<\/section>/)?.[0];
  assert.ok(comparison);
  assert.match(comparison, /비교할 이전 세대/);
  const options = comparison.match(/<select\b[^>]*data-testid="generation-select"[^>]*>(.*?)<\/select>/)?.[1];
  assert.equal(options, '<option value="3" selected="">3세대</option><option value="1">1세대</option>');
  assert.match(comparison, /퇴역 당시 세대 \(5\).*퇴역.*<dd>5<\/dd>/);
  assert.match(comparison, /조회 가능한 이전 세대.*세대 교체.*<dd>3<\/dd>.*previous-first/);
  assert.doesNotMatch(comparison, /previous-later/);
});

test("retired comparison omits the selector when records cover only one older generation", () => {
  const [reference, previous] = row.events;
  const html = renderToStaticMarkup(createElement(RetiredHistory, {
    row: { ...row, events: [reference, previous, { ...previous, kind: "moved" }] }, sites,
  }));

  assert.match(html, /조회 가능한 이전 세대.*세대 교체.*<dd>3<\/dd>/);
  assert.doesNotMatch(html, /data-testid="generation-select"/);
});

test("empty retired history displays a zero count without timeline entries", () => {
  const html = renderToStaticMarkup(createElement(RetiredHistory, {
    row: { ...row, events: [] }, sites,
  }));
  assert.match(html, /등록 이력 0건 표시 · 표시할 기록이 없습니다\./);
  assert.doesNotMatch(html, /<ol>|<li>/);
  assert.doesNotMatch(html, /data-testid="generation-select"/);
});
