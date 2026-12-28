import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { RolloutFollowupView as View } from "../../src/components/management/RolloutFollowupView.tsx";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";

let vite: ViteDevServer | undefined;
let cacheDir: string | undefined;
let RolloutFollowupView: typeof View;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "rete-rollout-progress-"));
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    cacheDir,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RolloutFollowupView } = await vite.ssrLoadModule("/src/components/management/RolloutFollowupView.tsx"));
});

after(async () => {
  try {
    await vite?.close();
  } finally {
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  }
});

const asOf = "2026-12-28T01:00:00Z";

function device(index: number, after: string | null, outcome: FollowupRow["outcome"] = "below"): FollowupRow {
  return {
    id: `synthetic-${index}`,
    generation: 1,
    os: "linux",
    arch: "x64",
    target: "3.0.0",
    stage: 0,
    before: "1.0.0+previous",
    after,
    receivedAt: after === null ? null : asOf,
    outcome,
  };
}

function render(rows: FollowupRow[]) {
  return renderToStaticMarkup(createElement(RolloutFollowupView, {
    result: { rows, asOf, baselineAt: "2026-12-28T00:00:00Z", excluded: 0 },
  }));
}

test("progress counts all below-target devices and labels only their visible rows", () => {
  const rows = [
    device(0, "0.9.0"),
    device(1, "1.0.0+new"),
    device(2, "2.0.0"),
    device(3, null),
    device(4, "3.0.0", "met"),
    ...Array.from({ length: 7 }, (_, index) => device(index + 5, "2.0.0")),
  ];
  const html = render(rows);
  assert.match(html, /data-testid="rollout-progress-summary">목표 미달 중 버전 하락 1대 · 버전 동일 1대 · 버전 상승 8대 · 비교 불가 1대/);
  assert.match(html, /SemVer 우선순위로 비교하며 빌드 메타데이터는 제외/);
  assert.match(html, /시험군 · 최초 12대<\/p><p>목표 충족 1대 · 목표 미달 11대/);
  assert.match(html, /일치 12대 · 표시 10대/);
  assert.match(html, /data-testid="rollout-followup-more"/);
  assert.doesNotMatch(html, /data-device-id="synthetic-10"/);
  const labels = Array.from(
    html.matchAll(/data-testid="rollout-progress-row">([^<]+)<\/dd>/g),
    match => match[1],
  );
  assert.deepEqual(labels, [
    "버전 하락", "버전 동일", "버전 상승", "비교 불가",
    ...Array<string>(5).fill("버전 상승"),
  ]);
  assert.doesNotMatch(html, /data-testid="rollout-progress-filter"/);
});

test("progress summary reports zero counts without below-target devices", () => {
  const html = render([device(0, "3.0.0", "met"), device(1, null, "waiting")]);
  assert.match(html, /data-testid="rollout-progress-summary">목표 미달 중 버전 하락 0대 · 버전 동일 0대 · 버전 상승 0대 · 비교 불가 0대/);
  assert.doesNotMatch(html, /data-testid="rollout-progress-(row|filter)"/);
});
