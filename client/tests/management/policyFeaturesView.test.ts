import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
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
  const detailModule = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx") as
    typeof import("../../src/components/management/DeviceDetail.tsx");
  DeviceDetail = detailModule.DeviceDetail;
});

after(async () => {
  await vite?.close();
});

const latest: RecentReport = {
  sequence: 42, receivedAt: "2026-12-28T00:02:00.000Z", os: "windows", version: "1.2.3",
};
const previous: RecentReport = {
  ...latest, sequence: 40, receivedAt: "2026-12-28T00:01:00.000Z",
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const terminal = { local: "allow", effective: "deny", version: 21 } as const;
const clipboard = { local: "allow", effective: "allow", version: 34 } as const;

const device: DeviceRecord = {
  id: "synthetic-policy-features",
  name: "합성 업무 기기",
  alias: null,
  site: { id: "synthetic-site", label: "합성 사업장" },
  group: null,
  owner: null,
  os: latest.os,
  version: latest.version,
  lastReportAt: latest.receivedAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
  recentReports: [latest, previous],
  policyEvidence: {
    terminal: { ...terminal, receivedAt: latest.receivedAt },
    "clipboard.text-image": { ...clipboard, receivedAt: latest.receivedAt },
  },
  policyHistory: [
    { sequence: latest.sequence, observation: { terminal, "clipboard.text-image": clipboard } },
    { sequence: previous.sequence, observation: { terminal: { ...terminal, version: 20 } } },
  ],
  featureHistory: [
    { sequence: latest.sequence, modules: { terminal: "available", "clipboard.text-image": "policy-blocked" } },
    { sequence: previous.sequence, modules: { "clipboard.text-image": "available" } },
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

const comparisonMarker = /data-testid="policy-features"/;
const transitionMarker = /data-testid="policy-features-(?:change|transition|delta)"/;

function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function policyDelta(row: string): string {
  const delta = row.match(/<dt>변경 전후<\/dt>\s*<dd\b[^>]*data-testid="policy-features-delta"[^>]*>(.*?)<\/dd>/s);
  assert.ok(delta, "Expected a 변경 전후 field in the policy feature row");
  return visibleText(delta[1]);
}

function policyDeltaTexts(html: string): string[] {
  return [...html.matchAll(/<li\b[^>]*data-testid="policy-features-row"[^>]*>(.*?)<\/li>/gs)]
    .map(([, row]) => policyDelta(row));
}

test("DeviceDetail renders a collapsed policy and feature comparison alongside existing histories", () => {
  const html = render();
  const comparison = html.match(/(<details\b[^>]*data-testid="policy-features"[^>]*>)(.*?)<\/details>/s);
  assert.ok(comparison);
  const [, openingTag, body] = comparison;
  assert.doesNotMatch(openingTag, /\sopen(?:\s|=|>)/);
  assert.match(body, /<summary\b[^>]*data-testid="policy-features-toggle"[^>]*>/);
  assert.match(visibleText(body), /기능·정책 보고 대조/);
  assert.match(visibleText(body), /전체 4건.*대조 필요 2건.*근거 부족 2건/);
  for (const marker of ["policy-history", "feature-history", "recent-reports"]) {
    assert.ok(html.includes(`data-testid="${marker}"`), marker);
  }

  const rows = [...body.matchAll(/<li\b[^>]*data-testid="policy-features-row"[^>]*>(.*?)<\/li>/gs)]
    .map(([, row]) => ({ html: row, text: visibleText(row) }));
  assert.equal(rows.length, 4);
  const [latestTerminal, latestClipboard, previousTerminal, previousClipboard] = rows;
  assert.match(latestTerminal.text, /\b42\b.*터미널.*사용 가능.*거부.*\b21\b.*대조 필요/);
  assert.match(latestClipboard.text, /\b42\b.*클립보드.*정책 차단.*허용.*\b34\b.*대조 필요/);
  assert.match(previousTerminal.text, /\b40\b.*터미널.*미확인.*거부.*\b20\b.*근거 부족/);
  assert.match(previousClipboard.text, /\b40\b.*클립보드.*사용 가능.*미확인.*미확인.*근거 부족/);
  assert.doesNotMatch(previousClipboard.text, /허용|\b34\b/);
  for (const row of rows) {
    assert.match(row.html, /<dd\b[^>]*data-testid="policy-features-transition"[^>]*>비교 불가<\/dd>/);
  }
  const kst = new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
  });
  for (const [index, row] of rows.entries()) {
    const { receivedAt } = index < 2 ? latest : previous;
    assert.ok(row.html.includes(`<time dateTime="${receivedAt}">${kst.format(new Date(receivedAt))} KST</time>`));
  }
});

test("DeviceDetail exposes feature status filters and keeps all report states visible by default", () => {
  const html = render({
    ...device,
    featureHistory: [
      { sequence: latest.sequence, modules: { terminal: "permission-required", "clipboard.text-image": "not-included" } },
      { sequence: previous.sequence, modules: { "clipboard.text-image": "available" } },
    ],
  });
  const comparison = html.match(/<details\b[^>]*data-testid="policy-features"[^>]*>(.*?)<\/details>/s);
  assert.ok(comparison);
  const [, body] = comparison;
  const statusFilter = body.match(/<select\b[^>]*data-testid="policy-features-status"[^>]*>(.*?)<\/select>/s);
  assert.ok(statusFilter);
  const options = [...statusFilter[1].matchAll(/<option\b[^>]*value="([^"]+)"[^>]*>(.*?)<\/option>/gs)]
    .map(([, value, label]) => [value, visibleText(label)]);
  assert.equal(options.length, 6);
  assert.deepEqual(Object.fromEntries(options), {
    all: "전체",
    available: "사용 가능으로 보고됨",
    missing: "미보고",
    "not-included": "빌드 미포함",
    "permission-required": "현장 권한 필요",
    "policy-blocked": "정책 차단",
  });
  assert.match(statusFilter[1], /<option\b[^>]*value="all"[^>]*\bselected(?:=""|(?=\s|>))/);
  for (const marker of ["policy-features-module", "policy-features-kind", "policy-features-reset"]) {
    assert.ok(body.includes(`data-testid="${marker}"`), marker);
  }
  const rows = [...body.matchAll(/<li\b[^>]*data-testid="policy-features-row"[^>]*>(.*?)<\/li>/gs)]
    .map(([, row]) => visibleText(row));
  assert.equal(rows.length, 4);
  assert.match(rows[0], /\b42\b.*터미널.*현장 권한 필요.*거부.*\b21\b.*기타 조합/);
  assert.match(rows[1], /\b42\b.*클립보드.*빌드 미포함.*허용.*\b34\b/);
  assert.match(rows[2], /\b40\b.*터미널.*미확인.*거부.*\b20\b.*근거 부족/);
  assert.match(rows[3], /\b40\b.*클립보드.*사용 가능.*미확인.*미확인.*근거 부족/);
  assert.match(visibleText(body), /전체 4건 중 4건 일치/);
  assert.match(visibleText(body), /권한 필요 보고만으로는.*OS 권한 변경.*정책 거부 여부를 판단할 수 없습니다/);
});

test("DeviceDetail renders transition choices and compares consecutive reports for each module", () => {
  const intermediate: RecentReport = { ...previous, sequence: 41 };
  const html = render({
    ...device,
    recentReports: [latest, intermediate, previous],
    policyHistory: [
      device.policyHistory![0],
      { sequence: 41, observation: {
        terminal: { ...terminal, effective: "allow" },
        "clipboard.text-image": { ...clipboard, version: 33 },
      } },
      device.policyHistory![1],
    ],
    featureHistory: [
      device.featureHistory![0],
      { sequence: 41, modules: { terminal: "policy-blocked", "clipboard.text-image": "policy-blocked" } },
      device.featureHistory![1],
    ],
  });
  const filter = html.match(/<select\b[^>]*data-testid="policy-features-change"[^>]*>(.*?)<\/select>/s);
  assert.ok(filter);
  const options = [...filter[1].matchAll(/<option\b[^>]*value="([^"]+)"[^>]*>(.*?)<\/option>/gs)]
    .map(([, value, label]) => [value, visibleText(label)]);
  assert.equal(options.length, 6);
  assert.deepEqual(Object.fromEntries(options), {
    all: "전체",
    both: "기능·유효 설정 모두 변경",
    feature: "기능 상태만 변경",
    policy: "유효 설정만 변경",
    same: "변화 없음",
    unknown: "비교 불가",
  });
  assert.match(filter[1], /<option\b[^>]*value="all"[^>]*\bselected(?:=""|(?=\s|>))/);
  const rows = [...html.matchAll(/<li\b[^>]*data-testid="policy-features-row"[^>]*>(.*?)<\/li>/gs)]
    .map(([, row]) => {
      const transition = row.match(/<dt>직전 순번 대비<\/dt>\s*<dd\b[^>]*data-testid="policy-features-transition"[^>]*>(.*?)<\/dd>/s);
      assert.ok(transition);
      return visibleText(transition[1]);
    });
  assert.deepEqual(rows, [
    "기능·유효 설정 모두 변경", "변화 없음",
    "비교 불가", "비교 불가",
    "비교 불가", "비교 불가",
  ]);
  assert.match(visibleText(html), /전체 6건 중 6건 일치/);
});

test("DeviceDetail hides the comparison when role-scoped evidence is absent", () => {
  const cases = [
    { policyEvidence: undefined, policyHistory: undefined, featureHistory: undefined },
    { policyEvidence: undefined },
    { policyHistory: undefined },
    { featureHistory: undefined },
    { recentReports: undefined },
  ] satisfies Partial<DeviceRecord>[];

  for (const overrides of cases) {
    const html = render({ ...device, ...overrides });
    assert.doesNotMatch(html, comparisonMarker, Object.keys(overrides).join(", "));
    assert.doesNotMatch(html, transitionMarker);
    assert.match(html, /data-testid="reported-features"/);
  }
});

test("DeviceDetail hides the comparison during refresh and when reporting stops", () => {
  assert.doesNotMatch(render(device, true), comparisonMarker);
  assert.doesNotMatch(render({ ...device, reportSuspended: true }), comparisonMarker);
});

const consecutivePrevious: RecentReport = { ...previous, sequence: latest.sequence - 1 };
const beforeTerminal = { ...terminal, effective: "approval_required", version: 20 } as const;
const afterTerminal = { ...terminal, effective: "allow" } as const;
const consecutive: DeviceRecord = {
  ...device,
  recentReports: [latest, consecutivePrevious],
  policyEvidence: {
    ...device.policyEvidence!,
    terminal: { ...afterTerminal, receivedAt: latest.receivedAt },
  },
  policyHistory: [
    { sequence: latest.sequence, observation: { terminal: afterTerminal, "clipboard.text-image": clipboard } },
    { sequence: consecutivePrevious.sequence, observation: {
      terminal: beforeTerminal, "clipboard.text-image": { ...clipboard, version: 33 },
    } },
  ],
  featureHistory: [
    { sequence: latest.sequence, modules: { terminal: "policy-blocked", "clipboard.text-image": "policy-blocked" } },
    { sequence: consecutivePrevious.sequence, modules: {
      terminal: "permission-required", "clipboard.text-image": "policy-blocked",
    } },
  ],
};

test("DeviceDetail shows before and after values for consecutive reports, including version-only changes", () => {
  assert.deepEqual(policyDeltaTexts(render(consecutive)), [
    "순번 41 → 42 기능 현장 권한 필요 → 정책 차단 유효 설정 승인 필요 → 허용 정책 버전 20 → 21",
    "순번 41 → 42 기능 정책 차단 → 정책 차단 유효 설정 허용 → 허용 정책 버전 33 → 34",
    "조회 범위 내 직전 보고 없음",
    "조회 범위 내 직전 보고 없음",
  ]);
});

test("DeviceDetail shows only the reason for gaps and for the oldest report in the query", () => {
  assert.deepEqual(policyDeltaTexts(render()), [
    "중간 순번 누락",
    "중간 순번 누락",
    "조회 범위 내 직전 보고 없음",
    "조회 범위 내 직전 보고 없음",
  ]);
});

test("DeviceDetail shows only the clock reason when receipt times reverse", () => {
  const reversedPrevious = { ...consecutivePrevious, receivedAt: "2026-12-28T00:03:00.000Z" };
  assert.deepEqual(policyDeltaTexts(render({ ...consecutive, recentReports: [latest, reversedPrevious] })), [
    "수신 시각 대조 불가",
    "수신 시각 대조 불가",
    "조회 범위 내 직전 보고 없음",
    "조회 범위 내 직전 보고 없음",
  ]);
});

test("DeviceDetail shows only the reason when current or previous feature or policy evidence is missing", () => {
  const oldest = "조회 범위 내 직전 보고 없음";
  assert.deepEqual(policyDeltaTexts(render({
    ...consecutive,
    featureHistory: [
      { sequence: latest.sequence, modules: { "clipboard.text-image": "policy-blocked" } },
      { sequence: consecutivePrevious.sequence, modules: { terminal: "permission-required" } },
    ],
  })), ["현재 보고 근거 부족", "직전 보고 근거 부족", oldest, oldest]);

  assert.deepEqual(policyDeltaTexts(render({
    ...consecutive,
    policyHistory: [
      { sequence: latest.sequence, observation: { terminal: afterTerminal } },
      { sequence: consecutivePrevious.sequence, observation: { "clipboard.text-image": { ...clipboard, version: 33 } } },
    ],
  })), ["직전 보고 근거 부족", "현재 보고 근거 부족", oldest, oldest]);
});

test("DeviceDetail omits deltas when the query excludes evidence or while refreshing", () => {
  assert.equal(policyDeltaTexts(render(consecutive)).length, 4);
  assert.doesNotMatch(render({ ...consecutive, policyHistory: undefined }), transitionMarker);
  assert.doesNotMatch(render(consecutive, true), transitionMarker);
});
