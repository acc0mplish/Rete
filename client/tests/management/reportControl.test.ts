import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ReportControl } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { ReportControlPanel } = await vite.ssrLoadModule("/src/components/management/ReportControlPanel.tsx") as
  typeof import("../../src/components/management/ReportControlPanel.tsx");

const control: ReportControl = {
  id: "device-001",
  generation: 3,
  suspended: false,
  revision: "a".repeat(64),
  events: [],
};

function render(value: ReportControl) {
  return renderToStaticMarkup(createElement(ReportControlPanel, {
    control: value,
    actorId: "admin-001",
    inventory: {},
    scopeRevision: "scope-1",
    onAccessError() {},
    onReload() {},
  }));
}

function impactText(html: string) {
  const impact = html.match(/data-testid="control-impact"><p>([^<]+)<\/p>/);
  assert.ok(impact, "impact guidance is visible before confirmation");
  return impact[1];
}

test("shows the target, its registration generation and the scope of a suspension before confirmation", () => {
  const html = render(control);
  assert.match(html, /data-testid="report-control"/);
  assert.match(html, /data-testid="request-suspend">관리 보고 정지<\/button>/);
  assert.match(html, /마지막 조회 상태 · 수락 중/);
  assert.doesNotMatch(html, /현재 상태/);
  assert.match(html, /device-001.*등록 세대 3/);
  assert.match(html, /원격 접속과 네트워크는 차단하지 않습니다/);
  assert.doesNotMatch(html, /data-testid="(?:request-resume|confirm-control|reload-control)"/);
  const impact = impactText(html);
  assert.match(impact, /대기 중인 보고 확인이 중단/);
  assert.match(impact, /보고 수락과 새 점유 요청이 거부/);
});

test("offers resume for a suspended device and renders the server receipt timestamp", () => {
  const html = render({
    ...control,
    suspended: true,
    events: [{ action: "suspend", actor: "admin-001", recordedAt: "2026-12-27T00:00:00.000Z" }],
  });
  assert.match(html, /data-testid="request-resume">관리 보고 재개<\/button>/);
  assert.match(html, /관리 보고 제어 이력 · 이 사업장 배정 이후/);
  assert.match(html, /admin-001.*<time dateTime="2026-12-27T00:00:00.000Z"/);
  assert.doesNotMatch(html, /data-testid="request-suspend"/);
  assert.doesNotMatch(html, /data-testid="confirm-control"/);
  const impact = impactText(html);
  assert.match(impact, /기존 작업은 자동으로 재시도되지 않습니다/);
  assert.match(impact, /현장 회수 기록은 별도로 확인/);
});

test("a moved device can remain suspended with no events since assignment to this site", () => {
  const html = render({ ...control, suspended: true, events: [] });
  assert.match(html, /data-testid="request-resume"/);
  assert.match(html, /마지막 조회 상태 · 정지/);
  assert.match(html, /이 사업장에 배정된 이후의 제어 이력이 없습니다\./);
  assert.doesNotMatch(html, /현재 상태|현재 등록 세대의 관리 보고 제어 이력/);
});
