import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as DeviceDetailComponent } from "../../src/components/management/DeviceDetail.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof DeviceDetailComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
});

after(async () => {
  await vite?.close();
});

const latest: RecentReport = {
  sequence: 42, receivedAt: "2026-12-28T00:02:00.000Z", os: "windows", version: "1.2.3",
};
const previous: RecentReport = {
  ...latest, sequence: 41, receivedAt: "2026-12-28T00:01:00.000Z",
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "pc_1", name: "업무용 기기", alias: null, site: { id: "site-1", label: "서울 사업장" },
  group: null, owner: null, os: latest.os, version: latest.version, lastReportAt: latest.receivedAt,
  reportState: "normal", collectionOutage: null, profile: missing, capabilities: [], lastError: missing, history: missing,
  enrollment: { generation: 2, events: [] },
  desktopBuild: {
    schemaVersion: 1, os: "windows", version: latest.version, profile: "full",
    terminalExcluded: true, microphoneExcluded: false, receivedAt: latest.receivedAt,
  },
  recentReports: [latest, previous],
  featureHistory: [
    { sequence: latest.sequence, modules: { terminal: "not-included" } },
    { sequence: previous.sequence, modules: { terminal: "available", "clipboard.text-image": "available" } },
  ],
};

function render(data: DeviceRecord = device, refreshing = false): string {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

function comparison(html: string) {
  const section = html.match(/(<section\b[^>]*data-testid="build-comparison"[^>]*>)(.*?)<\/section>/s);
  assert.ok(section, "기기 상세에 빌드 대조 섹션이 있어야 합니다.");
  return { tag: section[1], body: section[2] };
}

function rows(body: string) {
  return Array.from(body.matchAll(/(<([\w-]+)\b[^>]*data-testid="build-comparison-row"[^>]*>)(.*?)<\/\2>/gs),
    ([, tag, , content]) => ({ tag, text: visibleText(content) }));
}

function visibleText(html: string) {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("build comparison hides for ordinary members, before the first report and during refresh", () => {
  const visible = /data-testid="build-comparison"/;
  assert.match(render(), visible);
  const member = render({
    ...device, enrollment: undefined, history: { ...missing, reason: "forbidden" },
  });
  assert.match(member, /data-testid="desktop-build"/);
  assert.doesNotMatch(member, visible);
  assert.doesNotMatch(render({
    ...device, os: "unknown", version: "", reportState: "never-reported", lastReportAt: null,
    recentReports: [], featureHistory: [],
  }), visible);
  assert.doesNotMatch(render(device, true), visible);
  assert.match(render(device, false), visible);
});

test("administrator sees the M2 cell, Korean module and role labels, and previous report differences", () => {
  const html = render();
  assert.match(html, /data-testid="desktop-build"/);
  const { tag, body } = comparison(html);
  assert.doesNotMatch(tag, /data-reason=/);
  const copy = visibleText(body);
  assert.match(copy, /M2.*test-no-terminal-windows/);
  assert.match(copy, /직전.*순번\s*[:#]?\s*41\b/);
  for (const limit of [/권한/, /과거.*프로필/, /출처/]) assert.match(copy, limit);

  const displayed = rows(body);
  assert.deepEqual(displayed.map(({ tag }) => tag.match(/data-feature="([^"]+)"/)?.[1]),
    ["terminal", "clipboard.text-image", "core.host"]);
  const [terminal, clipboard, host] = displayed;
  assert.match(terminal.tag, /data-mismatch="true"/);
  for (const wording of [/터미널/, /기준\s*미포함/, /사용\s*가능/, /차이/]) assert.match(terminal.text, wording);
  assert.doesNotMatch(clipboard.tag, /data-mismatch="true"/);
  for (const wording of [/클립보드/, /텍스트/, /이미지/, /호스트/, /제어기/, /사용\s*가능/]) {
    assert.match(clipboard.text, wording);
  }
  assert.doesNotMatch(host.tag, /data-mismatch="true"/);
  assert.match(host.text, /호스트.*미확인/);

  const desktopBuild = { ...device.desktopBuild!, profile: "agent", terminalExcluded: false } as const;
  const agent = comparison(render({ ...device, desktopBuild })).body;
  assert.match(rows(agent)[2].text, /에이전트/);
});

test("unavailable comparisons explain why without substituting older module evidence", () => {
  const older = { ...previous, sequence: 40, receivedAt: "2026-12-28T00:00:00.000Z" };
  const olderHistory = { sequence: older.sequence, modules: { terminal: "available" } } as const;
  const cases = [
    { reason: "missing", wording: /누락|없|미보고/, reports: [latest] },
    { reason: "missing", wording: /누락|없|미보고/, reports: [latest, previous, older] },
    { reason: "gap", wording: /순번.*(?:연속|간격|건너|차이|공백)/, reports: [latest, older] },
    { reason: "clock", wording: /시각|시간/, reports: [latest, { ...previous, receivedAt: "2026-12-28T00:03:00.000Z" }, older] },
    { reason: "changed", wording: /(?:OS|운영체제|버전).*(?:변경|다르|다릅|달라|차이)/, reports: [latest, { ...previous, version: "1.2.2" }, older] },
  ];
  for (const { reason, wording, reports } of cases) {
    const { tag, body } = comparison(render({
      ...device, recentReports: reports, featureHistory: [olderHistory],
    }));
    assert.equal(tag.match(/data-reason="([^"]+)"/)?.[1], reason);
    assert.match(visibleText(body), wording);
    const terminal = rows(body)[0];
    assert.ok(terminal);
    assert.match(terminal.text, /미확인/);
    assert.doesNotMatch(terminal.text, /사용\s*가능/);
    assert.doesNotMatch(body, /data-mismatch="true"/);
  }
});
