import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, PolicyEvidence, PolicyHistoryEntry, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as DeviceDetailComponent } from "../../src/components/management/DeviceDetail.tsx";

import type { filterPolicyHistory as PolicyHistoryFilter } from "../../src/components/management/PolicyHistory.tsx";

let filterPolicyHistory: typeof PolicyHistoryFilter;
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
  ({ filterPolicyHistory } = await vite.ssrLoadModule("/src/components/management/PolicyHistory.tsx"));
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
});

after(async () => {
  await vite?.close();
});

const receivedAt = "2026-12-27T00:00:00.000Z";
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-1",
  name: "업무용 기기",
  alias: null,
  site: { id: "site-1", label: "서울 사업장" },
  group: null,
  owner: null,
  os: "windows",
  version: "0.5.7",
  lastReportAt: receivedAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
};

const evidence: PolicyEvidence = {
  terminal: { local: "allow", effective: "approval_required", version: 9, receivedAt },
  "clipboard.text-image": { local: "deny", effective: "deny", version: 13, receivedAt },
};

function render(data: DeviceRecord, refreshing = false) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

const terminal = { local: "allow", effective: "approval_required", version: 9 } as const;
const clipboard = { local: "deny", effective: "deny", version: 13 } as const;

function report(sequence: number, time = receivedAt): RecentReport {
  return { sequence, receivedAt: time, os: "windows", version: "0.5.7" };
}

function historyRows(html: string) {
  return [...html.matchAll(/<li[^>]*data-testid="policy-history-row"[^>]*>(.*?)<\/li>/gs)]
    .map(match => match[1]);
}

function withHistory(history: readonly PolicyHistoryEntry[], reports = history.map(entry => report(entry.sequence))) {
  return { ...device, policyEvidence: evidence, policyHistory: history, recentReports: reports };
}

test("renders collapsed history below current evidence with newest-first KST receipt times", () => {
  const html = render(withHistory([
    { sequence: 20, observation: null },
    { sequence: 19, observation: { terminal } },
    { sequence: 18, observation: { terminal, "clipboard.text-image": clipboard } },
  ], [report(20), report(19, "2026-12-26T23:59:00Z"), report(18, "2026-12-26T23:58:00Z")]));
  assert.match(html, /data-testid="policy-evidence".*?<\/section><details[^>]+data-testid="policy-history"><summary data-testid="policy-history-toggle">최근 정책 보고 이력/s);
  assert.doesNotMatch(html, /<details[^>]*data-testid="policy-history"[^>]*\bopen\b/);
  assert.match(html, /data-testid="policy-history-module"><option value="all" selected="">전체<\/option>.*value="terminal".*value="clipboard.text-image"/s);
  assert.match(html, /data-testid="policy-history-filter"><option value="all" selected="">전체<\/option>.*value="lower".*value="changed".*value="missing"/s);
  assert.match(html, /data-testid="policy-history-reset">초기화<\/button>/);
  assert.match(html, /role="status">전체 3건 중 3건 일치<\/p>/);
  const rows = historyRows(html);
  assert.equal(rows.length, 3);
  const kst = new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
  }).format(new Date(receivedAt));
  assert.match(rows[0], /순번<\/dt><dd>20<\/dd>/);
  assert.ok(rows[0].includes(`<time dateTime="${receivedAt}">${kst} KST</time>`));
  assert.match(rows[0], /보고 근거 없음/);
  assert.doesNotMatch(rows[0], /로컬 설정|유효 설정|정책 버전/);
  assert.match(rows[1], /순번<\/dt><dd>19<\/dd>.*로컬 설정<\/dt><dd>허용.*유효 설정<\/dt><dd>승인 필요.*정책 버전<\/dt><dd>9.*텍스트·이미지 클립보드.*모듈 보고 근거 없음/s);
  assert.match(rows[2], /순번<\/dt><dd>18<\/dd>.*텍스트·이미지 클립보드.*로컬 설정<\/dt><dd>거부.*유효 설정<\/dt><dd>거부.*정책 버전<\/dt><dd>13/s);
});

test("marks only same-module changes against the preceding consecutive report", () => {
  const older = { sequence: 4, observation: {
    terminal: { ...terminal, version: 10 }, "clipboard.text-image": { ...clipboard, effective: "allow" },
  } } satisfies PolicyHistoryEntry;
  const newer = { sequence: 5, observation: { terminal, "clipboard.text-image": clipboard } };
  const [row] = historyRows(render(withHistory([newer, older])));
  assert.match(row, /보고된 정책 버전 하락 \(10 → 9\)/);
  assert.match(row, /동일 버전 유효값 변경 \(허용 → 거부\)/);

  for (const data of [
    withHistory([newer, { ...older, sequence: 3 }]),
    withHistory([newer, older], [report(5, "2026-12-26T23:59:00Z"), report(4)]),
    withHistory([newer, older], [report(5, "invalid"), report(4)]),
    withHistory([newer, { sequence: 4, observation: null }, { ...older, sequence: 3 }]),
    withHistory([newer, { sequence: 4, observation: { terminal } }, { ...older, sequence: 3 }]),
  ]) {
    const [latest] = historyRows(render(data));
    assert.doesNotMatch(latest, /버전 하락|유효값 변경/);
  }
});

test("hides history without eligible current evidence and during refresh", () => {
  const data = withHistory([{ sequence: 5, observation: { terminal, "clipboard.text-image": clipboard } }]);
  assert.doesNotMatch(render(data, true), /data-testid="policy-history"/);
  for (const overrides of [
    { policyEvidence: undefined },
    { policyHistory: undefined },
    { reportSuspended: true },
    { collectionOutage: { site: device.site, lastConfirmedAt: receivedAt } },
    { reportState: "delayed" },
    { lastReportAt: null },
  ] satisfies Partial<DeviceRecord>[]) {
    assert.doesNotMatch(render({ ...data, ...overrides }), /data-testid="policy-history"/);
  }
});

test("cross-filters original report rows and projects only the selected module", () => {
  const history: PolicyHistoryEntry[] = [
    { sequence: 7, observation: { terminal, "clipboard.text-image": clipboard } },
    { sequence: 6, observation: {
      terminal: { ...terminal, version: 10 }, "clipboard.text-image": { ...clipboard, effective: "allow" },
    } },
    { sequence: 5, observation: { terminal: { ...terminal, version: 10 } } },
    { sequence: 4, observation: null },
  ];
  const reports = history.map(entry => report(entry.sequence));
  const select = (module: Parameters<typeof filterPolicyHistory>[3], condition: Parameters<typeof filterPolicyHistory>[4]) =>
    filterPolicyHistory(history, reports, Date.parse, module, condition);
  const sequences = (rows: ReturnType<typeof select>) => rows.map(row => row.sequence);

  assert.deepEqual(sequences(select("all", "all")), [7, 6, 5, 4]);
  assert.deepEqual(sequences(select("all", "lower")), [7]);
  assert.deepEqual(sequences(select("all", "changed")), [7]);
  assert.deepEqual(sequences(select("all", "missing")), [5, 4]);
  assert.deepEqual(sequences(select("terminal", "missing")), [4]);
  assert.deepEqual(sequences(select("clipboard.text-image", "missing")), [5, 4]);
  assert.deepEqual(sequences(select("terminal", "changed")), []);
  assert.deepEqual(sequences(select("clipboard.text-image", "lower")), []);
  const [row] = select("clipboard.text-image", "changed");
  assert.deepEqual(row.selectedModules.map(({ module }) => module), ["clipboard.text-image"]);
  assert.equal(row.selectedModules[0].prior?.effective, "allow");
});

test("filter comparisons cannot cross a sequence gap, reversed time, or absent evidence", () => {
  const newer = { sequence: 5, observation: { terminal } };
  const older = { sequence: 4, observation: { terminal: { ...terminal, version: 10 } } };
  for (const [history, reports] of [
    [[newer, { ...older, sequence: 3 }], [report(5), report(3)]],
    [[newer, older], [report(5, "2026-12-26T23:59:00Z"), report(4)]],
    [[newer, older], [report(5), report(4, "invalid")]],
    [[newer, { sequence: 4, observation: {} }, { ...older, sequence: 3 }], [report(5), report(4), report(3)]],
  ] satisfies [PolicyHistoryEntry[], RecentReport[]][]) {
    assert.deepEqual(filterPolicyHistory(history, reports, Date.parse, "terminal", "lower"), []);
  }
});
