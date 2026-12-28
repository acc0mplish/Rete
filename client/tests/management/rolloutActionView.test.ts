import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Actions from "../../src/components/management/RolloutActionFilter.tsx";
import type { RolloutFollowupView as FollowupView } from "../../src/components/management/RolloutFollowupView.tsx";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";

let vite: ViteDevServer | undefined;
let RolloutActionFilter: typeof Actions.RolloutActionFilter;
let RolloutActionRow: typeof Actions.RolloutActionRow;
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
  ({ RolloutActionFilter, RolloutActionRow } = await vite.ssrLoadModule("/src/components/management/RolloutActionFilter.tsx"));
  ({ RolloutFollowupView } = await vite.ssrLoadModule("/src/components/management/RolloutFollowupView.tsx"));
});

after(async () => {
  await vite?.close();
});

const actions = [
  ["evidence", "보고 근거"],
  ["space", "설치 공간"],
  ["platform", "운영체제"],
  ["unknown", "진단 정보"],
  ["architecture", "아키텍처"],
  ["build", "빌드 보고"],
] as const;

function device(index: number, overrides: Partial<FollowupRow> = {}): FollowupRow {
  return {
    id: `device-${index}`,
    generation: 1,
    os: "windows",
    arch: "x64",
    target: "2.0.0",
    stage: 0,
    before: "1.0.0",
    after: null,
    receivedAt: null,
    outcome: "unverified",
    ...overrides,
  };
}

test("action filter counts all six actions, including zero and legacy rows", () => {
  const rows = [
    ...actions.map(([action], index) => device(index, { action })),
    device(6),
    device(7, { outcome: "changed", action: "space" }),
  ];
  for (const sample of [rows, rows.slice(6)]) {
    const html = renderToStaticMarkup(createElement(RolloutActionFilter, {
      rows: sample, value: "platform", onChange: () => {},
    }));
    const select = html.match(/<select\b[^>]*data-testid="rollout-action-filter"[^>]*>(.*?)<\/select>/s)?.[1];
    assert.ok(select);
    assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map(match => match[1]).sort(),
      ["all", ...actions.map(([action]) => action)].sort());
    assert.match(select, /<option value="platform"[^>]*selected=""/);
    const summary = html.match(/<([\w-]+)\b[^>]*data-testid="rollout-action-summary"[^>]*>(.*?)<\/\1>/s)?.[2];
    assert.ok(summary);
    const summaryText = summary.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const full = sample === rows;
    assert.match(summaryText, new RegExp(`확인 불가\\s+${full ? 7 : 1}대`));
    for (const [action, label] of actions) {
      const count = Number(full) + Number(action === "evidence");
      assert.match(summaryText, new RegExp(`${label}\\s+${count}대`));
    }
  }
});

test("action rows render OS-specific guidance and fall back to report evidence", () => {
  const render = (row: FollowupRow) => renderToStaticMarkup(
    createElement("dl", null, createElement(RolloutActionRow, { row })),
  );
  const guidance = [
    ["windows", /서비스/, /로그인/],
    ["macos", /화면/, /입력/],
    ["linux", /세션/, /캡처/, /입력/],
  ] as const;
  for (const [os, ...patterns] of guidance) {
    const html = render(device(0, { os, action: "platform" }));
    assert.match(html, /<dt\b[^>]*>[^<]+<\/dt><dd\b[^>]*data-testid="rollout-action-row"/);
    for (const pattern of patterns) assert.match(html, pattern);
  }
  assert.equal(render(device(0)), render(device(0, { action: "evidence" })));
  assert.match(render(device(0)), /보고 근거/);
  assert.equal(render(device(0, { outcome: "met", action: "platform" })), "<dl></dl>");
});

test("initial follow-up hides the action filter and preserves the fixed denominator", () => {
  const rows = [
    device(0),
    ...Array.from({ length: 9 }, (_, index) => device(index + 1, { outcome: "waiting" })),
    device(10, { action: "build" }),
  ];
  const html = renderToStaticMarkup(createElement(RolloutFollowupView, {
    result: { rows, baselineAt: "2026-12-28T00:00:00Z", asOf: "2026-12-28T01:00:00Z", excluded: 3 },
  }));
  assert.doesNotMatch(html, /data-testid="rollout-action-filter"/);
  assert.match(html, /최초 후보 11대 · 최초 제외 3대/);
  assert.match(html, /확인 불가 2대/);
  assert.match(html, /일치 11대 · 표시 10대/);
  assert.doesNotMatch(html, /data-device-id="device-10"/);
  const visible = html.split('data-testid="rollout-followup-row"').slice(1);
  assert.equal(visible.length, 10);
  assert.match(visible[0], /<dd\b[^>]*data-testid="rollout-action-row"/);
  for (const row of visible.slice(1)) assert.doesNotMatch(row, /data-testid="rollout-action-row"/);
});
