import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage } from "../../src/components/management/contracts.ts";
import type { AttemptKind } from "../../src/components/management/attemptEvidence.ts";
import { attemptLabels } from "../../src/components/management/attemptLabels.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchWatchResults } = await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
  typeof import("../../src/components/management/BatchWatch.tsx");
const { AttemptFilters } = await vite.ssrLoadModule("/src/components/management/AttemptFilters.tsx") as
  typeof import("../../src/components/management/AttemptFilters.tsx");

const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:30.000Z";
const asOf = "2026-12-27T00:02:00.000Z";
const ordinary: BatchWatchPage = {
  operationId: "00000000-0000-4000-8000-000000000010",
  scopeRevision: "a".repeat(64),
  startedAt,
  snapshotHash: "b".repeat(64),
  items: [
    { id: "synthetic-checking", generation: 10, state: "received",
      watchId: "00000000-0000-4000-8000-000000000011", finishedAt, sequence: 42 },
    { id: "synthetic-none", generation: 2, state: "waiting",
      watchId: "00000000-0000-4000-8000-000000000012", finishedAt: null, sequence: null },
    { id: "synthetic-excluded", generation: 10, state: "busy",
      watchId: null, finishedAt: null, sequence: null },
  ],
};
const selected: BatchWatchPage = {
  ...ordinary, asOf,
  attempts: ordinary.items.map(({ id, watchId }, index) => ({
    id, watchId, attempts: index === 0 ? [{
      attempt: 1, sequence: 42, state: "checking", claimedAt: startedAt, startedAt,
      expiresAt: "2026-12-27T00:01:00.000Z",
    }] : [],
  })),
};

const render = (page: BatchWatchPage) => renderToStaticMarkup(createElement(BatchWatchResults, { page }));

function selectMarkup(html: string, name: "kind" | "generation") {
  const match = html.match(new RegExp(`<select\\b[^>]*data-testid="batch-attempt-${name}"[^>]*>(.*?)</select>`, "s"));
  assert.ok(match, `missing ${name} select`);
  return match[1];
}

test("attempt results show whole-page filter counts and keep same-sequence checking unresolved", () => {
  const html = render(selected);
  const kinds = selectMarkup(html, "kind");
  assert.match(kinds, /value="all" selected="">[^<]*3대/);
  for (const kind of ["checking", "none", "excluded"] as const) {
    assert.match(kinds, new RegExp(`value="${kind}"[^>]*>${attemptLabels[kind]}[^<]*1대`));
  }
  const generations = selectMarkup(html, "generation");
  assert.match(generations, /value="all" selected="">[^<]*3대/);
  assert.match(generations, /value="2"[^>]*>[^<]*1대.*value="10"[^>]*>[^<]*2대/s);
  assert.match(html, /<dt>수신 확인<\/dt><dd>1대<\/dd>/);
  assert.match(html, /<dt>동일 순번 보고 수락<\/dt><dd>0대<\/dd>/);
  assert.match(html, /<dt>결과 미확인<\/dt><dd>1대<\/dd>/);
  assert.match(html, /data-testid="batch-manual-count"[^>]*>수동 대조 1대</);
  assert.match(html, /결과 3대 \/ 전체 3대/);
  const rows = html.split('data-testid="batch-watch-row"').slice(1);
  assert.equal(rows.length, 3);
  for (const [index, kind] of (["checking", "none", "excluded"] as const).entries()) {
    assert.match(rows[index], /data-testid="batch-attempt-evidence"/);
    assert.ok(rows[index].includes(attemptLabels[kind]));
  }
  assert.match(rows[0], /<dt>상태<\/dt><dd>수신 확인<\/dd>/);
  assert.match(rows[0], /<dt>안내<\/dt><dd>결과 미확인[^<]*저널[^<]*대조/);
});

test("controlled evidence and generation selections coexist with whole-page counts", () => {
  const evidence = new Map<string, AttemptKind>([
    ["synthetic-checking", "checking"], ["synthetic-none", "none"], ["synthetic-excluded", "excluded"],
  ]);
  const html = renderToStaticMarkup(createElement(AttemptFilters, {
    items: selected.items, evidence, kind: "checking", generation: 2,
    onChange: () => assert.fail("SSR changed filters"),
  }));
  assert.match(selectMarkup(html, "kind"), /value="checking" selected="">결과 미확인[^<]*1대/);
  assert.match(selectMarkup(html, "generation"), /value="2" selected="">[^<]*1대/);
  assert.match(selectMarkup(html, "generation"), /value="10"[^>]*>[^<]*2대/);
  const description = html.match(/<p\b[^>]*>([^<]*후속 점검[^<]*)<\/p>/)?.[1] ?? "";
  assert.match(description, /결과 미확인/);
  assert.match(description, /세 번째 점유 시작 전 만료/);
  assert.match(description, /상태, 검색어, 시도 근거, 등록 세대 조건도 모두 적용/);
});

test("attempt results show manual guidance after the third lease expires before starting", () => {
  const html = render({
    ...selected,
    asOf: "2026-12-27T00:04:00.000Z",
    attempts: selected.attempts!.map((row, index) => index === 1 ? {
      ...row,
      attempts: [0, 1, 2].map(minute => ({
        attempt: minute + 1, sequence: 43, state: "expired" as const, startedAt: null,
        claimedAt: `2026-12-27T00:0${minute}:00.000Z`,
        expiresAt: `2026-12-27T00:0${minute + 1}:00.000Z`,
      })),
    } : row),
  });
  assert.match(html, /data-testid="batch-manual-count"[^>]*>수동 대조 2대</);
  assert.match(html, /후속 점검 대상[^<]*결과 미확인[^<]*세 번째 점유[^<]*만료[^<]*재실행 대상이 아닙니다/);
  const rows = html.split('data-testid="batch-watch-row"').slice(1);
  assert.equal(rows.length, 3);
  assert.match(rows[1], /<dt>안내<\/dt><dd>점유 3회 한도[^<]*저널[^<]*수동으로 대조/);
});

test("ordinary and follow-up pages retain existing controls without attempt evidence", () => {
  const followUp: BatchWatchPage = {
    ...ordinary, asOf,
    followUp: ordinary.items.map(item => ({
      id: item.id, status: item.sequence === null ? "never-reported" : "normal",
      lastReportAt: item.finishedAt, lastSequence: item.sequence,
    })),
  };
  for (const page of [ordinary, followUp]) {
    const html = render(page);
    assert.doesNotMatch(html, /data-testid="batch-attempt-(kind|generation|evidence)"|batch-attempts-summary|batch-manual-count|수동 대조/);
    for (const control of ["filter", "search", "attention", "clear"]) {
      assert.ok(html.includes(`data-testid="batch-watch-${control}"`));
    }
    assert.match(html, /결과 3대 \/ 전체 3대/);
  }
  assert.match(render(followUp), /data-testid="batch-follow-up-summary"/);
});

test("a mismatched attempt response suppresses the entire result", () => {
  const html = render({ ...selected, attempts: [] });
  assert.doesNotMatch(html, /data-testid="batch-(watch-summary|watch-row|attempts-summary|attempt-kind|attempt-generation|attempt-evidence)"/);
});
