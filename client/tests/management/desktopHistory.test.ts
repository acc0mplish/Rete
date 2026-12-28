import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DesktopHistoryEntry, DeviceRecord, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as Detail } from "../../src/components/management/DeviceDetail.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof Detail;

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

const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "synthetic-device", name: "시험 기기", alias: null, site: { id: "site-b", label: "사업장 B" },
  group: null, owner: null, os: "macos", version: "2.0.0", lastReportAt: null,
  reportState: "normal", collectionOutage: null, profile: missing, capabilities: [], lastError: missing, history: missing,
};
const build = {
  schemaVersion: 1, os: "macos", version: "2.0.0", profile: "controller",
  terminalExcluded: true, microphoneExcluded: false,
} as const;
const history: readonly DesktopHistoryEntry[] = [
  { sequence: 19, build },
  { sequence: 17, build: { ...build, version: "1.9.0", profile: "full", terminalExcluded: false, microphoneExcluded: true } },
  { sequence: 16, build: null },
  { sequence: 15, build: { ...build, version: "1.8.0" } },
  { sequence: 14, build: { ...build, os: "windows", version: "1.7.0" } },
];
const reports: readonly RecentReport[] = history.map(({ sequence, build }, index) => ({
  sequence, os: build?.os ?? "macos", version: build?.version ?? "1.8.1",
  receivedAt: new Date(Date.UTC(2026, 11, 27, 18, 4 - index)).toISOString(),
}));

function render(data: DeviceRecord, refreshing = false): string {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

const historyMarker = 'data-testid="desktop-history"';

test("renders accepted reports in order with KST, build changes and evidence limits", () => {
  const html = render({
    ...device, lastReportAt: reports[0].receivedAt, recentReports: reports, desktopHistory: history,
    desktopBuild: { ...build, receivedAt: reports[0].receivedAt },
  });
  const panel = html.match(/<details[^>]*data-testid="desktop-history"[^>]*>.*?<\/details>/)?.[0];
  assert.ok(panel);
  assert.match(panel, /<summary>/);
  for (const limit of ["설치 성공", "실행 권한", "실제 기능"]) assert.ok(panel.includes(limit));

  const rows = [...panel.matchAll(/<li[^>]*data-testid="desktop-history-row"[^>]*>(.*?)<\/li>/g)]
    .map((match) => match[1]);
  assert.deepEqual(rows.map((row) => Number(row.match(/<dd>(\d+)<\/dd>/)?.[1])), history.map((entry) => entry.sequence));
  for (const [index, report] of reports.entries()) {
    assert.ok(rows[index].includes(`dateTime="${report.receivedAt}"`));
  }
  assert.match(rows[0], /28\.\s+0?3:04:00 KST/);
  assert.match(rows[0], /1\.9\.0.*→.*2\.0\.0/);
  assert.match(rows[0], /full.*→.*controller/);
  assert.match(rows[0], /터미널 제외<\/dt><dd>[^<]*설정 안 됨.*→.*설정됨/);
  assert.match(rows[0], /마이크 제외<\/dt><dd>[^<]*설정됨.*→.*설정 안 됨/);
  assert.match(rows[2], /미수집/);
  assert.doesNotMatch(rows[2], /<dt>(빌드 버전|빌드 프로필|터미널 제외|마이크 제외)<\/dt>/);
  assert.doesNotMatch(rows[1], /→/);
  assert.doesNotMatch(rows[3], /→/);
});

test("shows empty history after a move until the new binding receives a report", () => {
  const moved = { ...device, recentReports: [], desktopHistory: [] };
  const empty = render(moved);
  assert.ok(empty.includes(historyMarker));
  assert.match(empty, /수락된 보고가 없/);
  assert.doesNotMatch(empty, /data-testid="desktop-history-row"/);

  const firstReport = { ...reports[0], sequence: 20 };
  const reported = render({
    ...moved, lastReportAt: firstReport.receivedAt,
    recentReports: [firstReport], desktopHistory: [{ sequence: 20, build }],
    desktopBuild: { ...build, receivedAt: firstReport.receivedAt },
  });
  assert.equal([...reported.matchAll(/data-testid="desktop-history-row"/g)].length, 1);
  assert.match(reported, /data-testid="desktop-history-row"[^>]*>.*?<dd>20<\/dd>/);
});

test("hides history when omitted or while refreshing", () => {
  assert.ok(!render({ ...device, recentReports: [] }).includes(historyMarker));
  assert.ok(!render({ ...device, recentReports: [], desktopHistory: [] }, true).includes(historyMarker));
});

test("compares profile and exclusions only with adjacent evidence for the same OS", () => {
  const fullBuild = {
    ...build, profile: "full", terminalExcluded: false, microphoneExcluded: true,
  } as const;
  const windowsBuild = { ...build, os: "windows" } as const;
  const entries: readonly DesktopHistoryEntry[] = [
    { sequence: 19, build: windowsBuild },
    { sequence: 17, build: fullBuild },
    { sequence: 16, build: null },
    { sequence: 15, build },
    { sequence: 14, build: fullBuild },
  ];
  const recentReports = reports.map((report, index) => ({
    ...report, os: entries[index].build?.os ?? "macos", version: build.version,
  }));
  const html = render({
    ...device, lastReportAt: recentReports[0].receivedAt, recentReports, desktopHistory: entries,
  });
  const rows = [...html.matchAll(/<li[^>]*data-testid="desktop-history-row"[^>]*>(.*?)<\/li>/g)]
    .map((match) => match[1]);
  assert.equal(rows.length, entries.length);

  assert.match(rows[0], /빌드 프로필<\/dt><dd>controller<\/dd>/);
  assert.doesNotMatch(rows[0], /변경 ·/);
  assert.match(rows[1], /빌드 프로필<\/dt><dd>full<\/dd>/);
  assert.doesNotMatch(rows[1], /변경 ·/);
  assert.match(rows[2], /빌드 근거<\/dt><dd>미확인 \(미수집 또는 미제공\)<\/dd>/);
  assert.match(rows[3], /빌드 버전<\/dt><dd>2\.0\.0<\/dd>/);
  assert.match(rows[3], /빌드 프로필<\/dt><dd>변경 · full → controller<\/dd>/);
  assert.match(rows[3], /터미널 제외<\/dt><dd>변경 · 설정 안 됨 → 설정됨<\/dd>/);
  assert.match(rows[3], /마이크 제외<\/dt><dd>변경 · 설정됨 → 설정 안 됨<\/dd>/);
});
