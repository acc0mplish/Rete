import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { RolloutRows as Rows } from "../../src/components/management/RolloutRows.tsx";
import type { RolloutPreviewResults as Results } from "../../src/components/management/RolloutPreview.tsx";
import type { RolloutDevice, RolloutPlan } from "../../src/components/management/rolloutPlan.ts";

let vite: ViteDevServer | undefined;
let RolloutRows: typeof Rows;
let RolloutPreviewResults: typeof Results;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RolloutRows } = await vite.ssrLoadModule("/src/components/management/RolloutRows.tsx"));
  ({ RolloutPreviewResults } = await vite.ssrLoadModule("/src/components/management/RolloutPreview.tsx"));
});

after(async () => {
  await vite?.close();
});

function device(index: number): RolloutDevice {
  return { id: `device-${index}`, index, generation: index + 1, version: "1.2.3" };
}

function plan(total: number): RolloutPlan {
  const remaining = Array.from({ length: total - 9 }, (_, index) => device(index + 9));
  return {
    asOf: "2026-12-28T00:00:00Z",
    total,
    groups: [
      { os: "windows", arch: "x64", target: "2.0.0", stages: [
        [device(0), device(2), device(3), device(5), device(6)],
        [device(7), device(8), ...remaining],
      ] },
      { os: "linux", arch: "arm64", target: "2.1.0", stages: [[device(1)]] },
    ],
    excluded: [{ id: "device-4", index: 4, generation: 5, reason: "suspended" }],
  };
}

function render(total: number) {
  return renderToStaticMarkup(createElement(RolloutRows, { plan: plan(total) }));
}

test("rollout rows display group and exclusion results in original index order", () => {
  const html = render(11);
  const ids = Array.from(html.matchAll(/data-testid="rollout-row" data-device-id="([^"]+)"/g), match => match[1]);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, index) => `device-${index}`));
  assert.match(html, /등록 세대<\/dt><dd>5<\/dd><dt>제외 사유<\/dt><dd>보고 정지/);
  assert.match(html, /보고 도구 아키텍처<\/dt><dd>arm64/);
  assert.match(html, /보고 버전<\/dt><dd>1\.2\.3<\/dd><dt>목표 버전<\/dt><dd>2\.1\.0/);
  assert.match(html, /단계<\/dt><dd>시험군/);
  assert.match(html, /단계<\/dt><dd>후속 1단계/);
  assert.match(html, /후보 기기의 버전은 데스크톱 빌드 보고 기준입니다/);
  assert.doesNotMatch(html, /실제 설치본|설치 가능 여부|자동 확대/);
});

test("rollout preview labels reporting tools and shows safety guidance once", () => {
  const html = renderToStaticMarkup(createElement(RolloutPreviewResults, { plan: plan(11) }));
  assert.match(html, /보고 도구 x64 · 목표 2\.0\.0/);
  assert.match(html, /보고 도구 arm64 · 목표 2\.1\.0/);
  assert.match(html, /패키지, 서명, 프로필, 실제 설치본, 활성 세션은 확인하지 않았습니다\. 설치 가능 여부, 설치 성공, 자동 확대를 판단할 수 없습니다\./);
  assert.equal(html.match(/자동 확대/g)?.length, 1);
  assert.match(html, /저장하거나 실행하지 않는 초안입니다\. 최신 상태는 설치 전 점검을 다시 조회해 확인하세요\./);
});

test("rollout rows expose both filters and only offer more beyond ten matches", () => {
  const boundary = render(10);
  assert.match(boundary, /data-testid="rollout-filter"/);
  for (const filter of ["all", "pilot", "later", "excluded"]) {
    assert.ok(boundary.includes(`<option value="${filter}"`));
  }
  assert.match(boundary, /data-testid="rollout-search"/);
  assert.match(boundary, /전체 10대 · 일치 10대 · 표시 10대/);
  assert.doesNotMatch(boundary, /data-testid="rollout-more"/);

  const overflow = render(11);
  assert.match(overflow, /전체 11대 · 일치 11대 · 표시 10대/);
  assert.match(overflow, /data-testid="rollout-more"/);
});
