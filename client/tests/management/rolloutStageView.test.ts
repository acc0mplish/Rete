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
  const module = await vite.ssrLoadModule("/src/components/management/RolloutFollowupView.tsx") as {
    RolloutFollowupView: typeof View;
  };
  ({ RolloutFollowupView } = module);
});

after(async () => {
  await vite?.close();
});

const baselineAt = "2026-12-28T00:00:00Z";
const asOf = "2026-12-28T01:00:00Z";

function rowsForStage(
  group: Pick<FollowupRow, "os" | "arch" | "target"> & { stage: 0 | 1 | 2 | 3 },
  met: number,
  remaining: readonly FollowupRow["outcome"][],
): FollowupRow[] {
  return Array.from({ length: met + remaining.length }, (_, index): FollowupRow => {
    const outcome = index < met ? "met" : remaining[index - met];
    const hasEvidence = outcome === "met" || outcome === "below";
    return {
      ...group,
      id: `synthetic-${group.stage}-${index}`,
      generation: 1,
      before: "1.0.0",
      after: outcome === "met" ? group.target : outcome === "below" ? "1.5.0" : null,
      receivedAt: hasEvidence ? asOf : null,
      outcome,
    };
  });
}

const windows = { os: "windows", arch: "x64", target: "2.0.0" } as const;
const linux = { os: "linux", arch: "arm64", target: "3.0.0" } as const;
const rows = [
  ...rowsForStage({ ...windows, stage: 0 }, 1, ["below", "waiting", "unverified", "changed"]),
  ...rowsForStage({ ...windows, stage: 1 }, 19, ["below"]),
  ...rowsForStage({ ...linux, stage: 2 }, 1, []),
  ...rowsForStage({ ...linux, stage: 3 }, 39, ["unverified"]),
];

function render(rows: RolloutFollowup["rows"]): string {
  const result: RolloutFollowup = { baselineAt, asOf, excluded: 3, rows };
  return renderToStaticMarkup(createElement(RolloutFollowupView, { result }));
}

test("stage evidence uses the full baseline and keeps unresolved reports visible", () => {
  const html = render(rows);
  assert.match(html, /일치 66대 · 표시 10대/);
  assert.match(html, /최초 후보 66대 · 최초 제외 3대/);
  const stages = Array.from(html.matchAll(/<li\b[^>]*data-testid="rollout-followup-stage"[^>]*>(.*?)<\/li>/gs), match => match[1]);
  assert.equal(stages.length, 4);
  const expected = [
    { label: "시험군", total: 5, met: 1, required: 5, shortfall: 4, unresolved: 3 },
    { label: "후속 1단계", total: 20, met: 19, required: 20, shortfall: 1, unresolved: 0 },
    { label: "후속 2단계", total: 1, met: 1, required: 1, shortfall: 0, unresolved: 0 },
    { label: "후속 3단계", total: 40, met: 39, required: 39, shortfall: 0, unresolved: 1 },
  ];
  for (const { label, total, met, required, shortfall, unresolved } of expected) {
    const stage = stages.find(summary => summary.includes(`${label} · 최초 ${total}대`));
    assert.ok(stage, label);
    assert.match(stage, /data-testid="rollout-stage-evidence"/);
    const visibleText = stage.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.ok(visibleText.includes(`목표 충족 ${met}/${total}대`), label);
    assert.ok(visibleText.includes(`필요 ${required}대`), label);
    assert.ok(visibleText.includes(`부족 ${shortfall}대`), label);
    assert.ok(visibleText.includes(`추가 확인 ${unresolved}대`), label);
  }
  for (const reason of ["새 보고 대기 1대", "확인 불가 1대", "기준 변경 1대"]) {
    assert.ok(stages[0].includes(reason), reason);
  }
});

test("stage selector offers the whole list and every baseline group-stage", () => {
  const html = render(rows);
  const select = html.match(/<select\b[^>]*data-testid="rollout-stage-filter"[^>]*>(.*?)<\/select>/s);
  assert.ok(select);
  const options = Array.from(select[1].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>(.*?)<\/option>/gs));
  assert.equal(options.length, 5);
  assert.match(options[0][0], /\bselected=""/);
  assert.equal(options[0][1], "");
  assert.equal(options[0][2], "전체");

  for (const [group, osLabel, stage, label] of [
    [windows, "Windows", 0, "시험군"],
    [windows, "Windows", 1, "후속 1단계"],
    [linux, "Linux", 2, "후속 2단계"],
    [linux, "Linux", 3, "후속 3단계"],
  ] as const) {
    const key = JSON.stringify([group.os, group.arch, group.target, stage]).replaceAll('"', "&quot;");
    const option = options.find(([, value]) => value === key);
    assert.ok(option, label);
    for (const part of [osLabel, group.arch, group.target, label]) {
      assert.ok(option[2].includes(part), `${label}: ${part}`);
    }
  }
});

test("view states the limits of using report counts to evaluate a rollout", () => {
  const text = render(rows).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /시험군 전원/);
  assert.match(text, /95\s*%\s*초과/);
  assert.match(text, /확대 승인[^.!?]*(?:아닙니다|않습니다|없습니다)/);
  assert.match(text, /자동 확대[^.!?]*(?:아닙니다|않습니다|없습니다)/);
  assert.match(text, /설치 오류[^.!?]*판단할 수 없습니다/);
  assert.match(text, /최초 조회[^.!?]*설치 시작[^.!?]*15분[^.!?]*판정할 수 없습니다/);
  for (const limit of ["15분", "실패율", "패키지", "서명", "세션", "보류", "취소"]) {
    assert.ok(text.includes(limit), limit);
  }
});

test("empty baseline renders no stage evidence or stage choices", () => {
  const html = render([]);
  assert.match(html, /최초 후보 0대 · 최초 제외 3대/);
  assert.doesNotMatch(html, /data-testid="(?:rollout-stage-evidence|rollout-followup-stage)"/);
  const select = html.match(/<select\b[^>]*data-testid="rollout-stage-filter"[^>]*>(.*?)<\/select>/s);
  if (select) assert.match(select[1], /^<option value=""[^>]*>전체<\/option>$/);
});
