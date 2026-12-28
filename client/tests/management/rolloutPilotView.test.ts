import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { RolloutFollowupView as FollowupView } from "../../src/components/management/RolloutFollowupView.tsx";
import type { RolloutPilot as PilotView } from "../../src/components/management/RolloutPilot.tsx";
import type { FollowupRow, RolloutFollowup } from "../../src/components/management/rolloutFollowup.ts";

let vite: ViteDevServer | undefined;
let RolloutPilot: typeof PilotView;
let RolloutFollowupView: typeof FollowupView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RolloutPilot } = await vite.ssrLoadModule("/src/components/management/RolloutPilot.tsx"));
  ({ RolloutFollowupView } = await vite.ssrLoadModule("/src/components/management/RolloutFollowupView.tsx"));
});

after(async () => {
  await vite?.close();
});

const asOf = "2026-12-28T01:00:00Z";
const result: RolloutFollowup = {
  asOf,
  baselineAt: "2026-12-28T00:00:00Z",
  excluded: 8,
  rows: Array.from({ length: 112 }, (_, index): FollowupRow => ({
    id: `device-${index}`,
    generation: 2,
    os: "windows",
    arch: "x64",
    target: "2.0.0",
    stage: index < 5 ? 0 : index < 20 ? 1 : index < 50 ? 2 : 3,
    before: "1.0.0",
    after: index === 4 ? null : "2.0.0",
    receivedAt: index === 4 ? null : asOf,
    outcome: index === 4 ? "waiting" : "met",
  })),
};

function assertSelectedPilotFilter(html: string, value: string) {
  const select = html.match(/<select\b[^>]*data-testid="rollout-pilot-filter"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(select);
  for (const option of ["all", "gaps", "affected"]) {
    assert.match(select, new RegExp(`<option value="${option}"${option === value ? ' selected=""' : ""}>`));
  }
}

test("pilot filter renders the controlled selection and explains the review limits", () => {
  const impact = { groups: 1, gaps: new Set(["pilot"]), affected: new Set(["later"]) };
  for (const value of ["all", "gaps", "affected"] as const) {
    const html = renderToStaticMarkup(createElement(RolloutPilot, { impact, value, onChange: () => {} }));
    assertSelectedPilotFilter(html, value);
    assert.match(html, /시험군 목표 미충족/);
    assert.match(html, /영향받는 후속 후보/);
    assert.match(html, /같은 그룹/);
    assert.match(html, /설치 실패/);
    assert.match(html, /배포 중단/);
    assert.match(html, /확대 승인/);
  }
});

test("follow-up computes pilot impact across the full candidate set before pagination", () => {
  const html = renderToStaticMarkup(createElement(RolloutFollowupView, { result }));
  assertSelectedPilotFilter(html, "all");
  assert.match(html, /data-testid="rollout-pilot-summary"/);
  assert.match(html, /부족 그룹 1개 · 시험군 미충족 1대 · 후속 후보 107대/);
  assert.match(html, /최초 후보 112대 · 최초 제외 8대/);
  assert.match(html, /일치 112대 · 표시 10대/);
});

test("unavailable pilot impact hides the filter and keeps follow-up counts", () => {
  const pilot = renderToStaticMarkup(createElement(RolloutPilot, {
    impact: null, value: "affected", onChange: () => {},
  }));
  assert.match(pilot, /대조 불가/);
  assert.doesNotMatch(pilot, /<select\b/);

  const withoutPilots = { ...result, rows: result.rows.slice(5) };
  const html = renderToStaticMarkup(createElement(RolloutFollowupView, { result: withoutPilots }));
  assert.match(html, /대조 불가/);
  assert.doesNotMatch(html, /data-testid="rollout-pilot-filter"/);
  assert.match(html, /최초 후보 107대 · 최초 제외 8대/);
  assert.match(html, /일치 107대 · 표시 10대/);
});
