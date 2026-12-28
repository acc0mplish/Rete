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
const rows = Array.from({ length: 112 }, (_, index): FollowupRow => ({
  id: `device-${index}`,
  generation: 2,
  os: "windows",
  arch: "x64",
  target: "2.0.0",
  stage: index < 5 ? 0 : index < 25 ? 1 : index < 65 ? 2 : 3,
  before: "1.0.0",
  after: index === 24 ? "1.5.0" : "2.0.0",
  receivedAt: asOf,
  outcome: index === 24 ? "below" : "met",
}));

function render(rows: RolloutFollowup["rows"]) {
  const result: RolloutFollowup = { baselineAt: "2026-12-28T00:00:00Z", asOf, excluded: 8, rows };
  return renderToStaticMarkup(createElement(RolloutFollowupView, { result }));
}

function assertBaseline(html: string) {
  assert.match(html, /최초 후보 112대 · 최초 제외 8대/);
  assert.match(html, /목표 충족 111대 · 목표 미달 1대/);
  assert.match(html, /일치 112대 · 표시 10대/);
  assert.equal(Array.from(html.matchAll(/data-testid="rollout-followup-row"/g)).length, 10);
}

test("follow-up renders sequence impact and choices from the full baseline without fetching", t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("SSR must not fetch"));
  const html = render(rows);

  assert.match(html, /data-testid="rollout-sequence-summary"[^>]*>\s*확인 필요 그룹 1개 · 우선 확인 1대 · 이후 후보 87대/);
  const select = html.match(/<select\b[^>]*data-testid="rollout-sequence-filter"[^>]*>(.*?)<\/select>/s)?.[1];
  assert.ok(select);
  const options = Array.from(select.matchAll(/<option value="([^"]+)"[^>]*>(.*?)<\/option>/g));
  assert.deepEqual(options.map(([, value, label]) => [value, label]), [
    ["all", "전체"],
    ["gaps", "첫 확인 단계 미충족 기기"],
    ["affected", "이후 후보"],
  ]);
  assert.match(options[0][0], /\bselected=""/);
  assertBaseline(html);
  assert.equal(fetch.mock.callCount(), 0);
});

test("invalid stage partition shows comparison unavailable and keeps the existing baseline", t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("SSR must not fetch"));
  const html = render(rows.map((row, index) => index === 25 ? { ...row, stage: 1 } : row));

  assert.match(html, /단계별 영향 비교 불가/);
  assert.doesNotMatch(html, /data-testid="rollout-sequence-(?:summary|filter)"/);
  assert.match(html, /data-testid="rollout-pilot-filter"/);
  assertBaseline(html);
  assert.equal(fetch.mock.callCount(), 0);
});
