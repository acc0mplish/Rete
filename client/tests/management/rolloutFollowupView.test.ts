import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { RolloutFollowupView as View } from "../../src/components/management/RolloutFollowupView.tsx";
import type { FollowupRow, RolloutFollowup } from "../../src/components/management/rolloutFollowup.ts";

let vite: ViteDevServer | undefined;
let RolloutFollowupView: typeof View;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RolloutFollowupView } = await vite.ssrLoadModule("/src/components/management/RolloutFollowupView.tsx"));
});

after(async () => {
  await vite?.close();
});

const asOf = "2026-12-28T01:00:00Z";
const baselineAt = "2026-12-28T00:00:00Z";
const outcomes = ["met", "below", "waiting", "unverified", "changed"] as const;

function result(count: number): RolloutFollowup {
  return {
    asOf,
    baselineAt,
    excluded: 3,
    rows: Array.from({ length: count }, (_, index): FollowupRow => {
      const outcome = outcomes[index % outcomes.length];
      const hasEvidence = outcome === "met" || outcome === "below";
      return {
        id: `device-${index}`,
        generation: 2,
        os: index < 10 ? "windows" : "linux",
        arch: index < 10 ? "x64" : "arm64",
        target: "2.0.0",
        stage: index >= 5 && index < 10 ? 1 : 0,
        before: "1.0.0",
        after: hasEvidence ? (outcome === "met" ? "2.0.0" : "1.5.0") : null,
        receivedAt: hasEvidence ? asOf : null,
        outcome,
      };
    }),
  };
}

function render(count: number) {
  return renderToStaticMarkup(createElement(RolloutFollowupView, { result: result(count) }));
}

test("follow-up renders fixed group stages and counts beyond the first page", () => {
  const html = render(11);
  assert.match(html, /data-testid="rollout-followup"/);
  assert.match(html, /최초 조회 <time date[Tt]ime="2026-12-28T00:00:00Z"[^>]*>[^<]* 0?9:00:00 KST/);
  assert.match(html, /후속 확인 <time date[Tt]ime="2026-12-28T01:00:00Z"[^>]*>[^<]*10:00:00 KST/);
  assert.match(html, /최초 후보 11대 · 최초 제외 3대/);
  assert.match(html, /목표 충족 3대 · 목표 미달 2대 · 새 보고 대기 2대 · 확인 불가 2대 · 기준 변경 2대/);
  assert.equal(html.match(/data-testid="rollout-followup-stage"/g)?.length, 3);
  assert.match(html, /보고 도구 x64 · 목표 2\.0\.0<\/p><p>후속 1단계 · 최초 5대/);
  assert.match(html, /보고 도구 arm64 · 목표 2\.0\.0<\/p><p>시험군 · 최초 1대/);
  assert.match(html, /업데이트 성공이나 확대 승인을 뜻하지 않습니다/);
});

test("follow-up exposes filters, evidence and ten-device pagination", () => {
  const html = render(11);
  assert.match(html, /data-testid="rollout-followup-filter"/);
  for (const filter of ["all", ...outcomes]) assert.ok(html.includes(`<option value="${filter}"`));
  assert.match(html, /data-testid="rollout-followup-search"/);
  assert.match(html, /일치 11대 · 표시 10대/);
  const ids = Array.from(html.matchAll(/data-testid="rollout-followup-row" data-device-id="([^"]+)"/g), match => match[1]);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, index) => `device-${index}`));
  assert.match(html, /기준 등록 세대<\/dt><dd>2/);
  assert.match(html, /이전 버전<\/dt><dd>1\.0\.0<\/dd><dt>이후 버전<\/dt><dd>2\.0\.0/);
  assert.match(html, /서버 수신 시각<\/dt><dd><time date[Tt]ime="2026-12-28T01:00:00Z"/);
  assert.match(html, /후속 결과<\/dt><dd>새 보고 대기<\/dd>.*?이후 버전<\/dt><dd>확인 불가<\/dd><dt>서버 수신 시각<\/dt><dd>확인 불가/);
  assert.match(html, /data-testid="rollout-followup-more"/);
  assert.doesNotMatch(render(10), /data-testid="rollout-followup-more"/);
});

test("empty matches keep baseline counts separate", () => {
  const html = render(0);
  assert.match(html, /최초 후보 0대 · 최초 제외 3대/);
  assert.match(html, /일치 0대 · 표시 0대 · 조건에 맞는 기기가 없습니다/);
  assert.doesNotMatch(html, /data-testid="rollout-followup-(row|more)"/);
});
