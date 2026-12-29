import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Children, createElement, isValidElement } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceDetailProps, DeviceRecord } from "../../src/components/management/contracts.ts";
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

const observedAt = "2026-12-27T00:00:00Z";
const site = { id: "site-1", label: "서울 사업장" };
const device: DeviceRecord = {
  id: "installation-124",
  name: "업무용 기기",
  alias: "운영실",
  site,
  group: { id: "group-1", siteId: site.id, label: "설비팀" },
  owner: "김담당",
  os: "windows",
  version: "0.5.7",
  lastReportAt: observedAt,
  reportState: "delayed",
  collectionOutage: { site, lastConfirmedAt: "2026-12-27T00:05:00Z" },
  profile: { kind: "observed", value: "agent", observedAt },
  capabilities: [
    { id: "diagnostic", label: "진단", available: { kind: "missing", reason: "unsupported", observedAt: null } },
    { id: "terminal", label: "터미널", available: { kind: "missing", reason: "forbidden", observedAt: null } },
    { id: "display", label: "화면", available: { kind: "observed", value: false, observedAt } },
  ],
  lastError: { kind: "observed", value: { message: "장치 점검 필요", nextStep: "설치 로그를 확인하세요." }, observedAt },
  history: { kind: "observed", value: [{ receivedAt: observedAt, summary: "상태 보고 수신" }], observedAt },
};

const props: DeviceDetailProps = {
  id: device.id,
  detail: { kind: "ready", data: device, refreshing: false },
  layout: "panel",
  onClose: () => {},
  onRetry: () => {},
  onRegisterHeading: () => {},
};

function render(overrides: Partial<DeviceDetailProps> = {}) {
  return renderToStaticMarkup(createElement(DeviceDetail, { ...props, ...overrides }));
}

test("shows suspension without controls and preserves the receipt and report classification", () => {
  assert.doesNotMatch(render(), /report-suspended-detail/);
  for (const [reportState, collectionOutage, label] of [
    ["normal", null, "보고 정상"],
    ["delayed", device.collectionOutage, "보고 지연"],
    ["pending", device.collectionOutage, "판정 보류"],
  ] as const) {
    const html = render({ detail: { kind: "ready", refreshing: false, data: {
      ...device, reportSuspended: true, reportState, collectionOutage,
    } } });
    assert.match(html, /data-testid="report-suspended-detail"[^>]*>.*마지막 조회 상태 · 관리 보고 정지.*마지막으로 수락한 보고 기준.*기존 수신 기록과 수집 상태에 따른 판정/);
    assert.match(html, new RegExp(`<dt>(?:보고 상태|마지막 확인 상태)</dt><dd><span[^>]*>${label}</span>`));
    assert.match(html, /마지막 (?:성공 보고|수신)<\/dt><dd><time dateTime="2026-12-27T00:00:00Z"/i);
    assert.match(html, /이전 보고의 오류.*이전 보고의 기능 상태/);
    assert.doesNotMatch(html, /data-testid="(?:report-control|request-resume)"/);
  }
});

test("distinguishes suspension before the first accepted report", () => {
  const html = render({ detail: { kind: "ready", refreshing: false, data: {
    ...device, reportSuspended: true, reportState: "never-reported", collectionOutage: null, lastReportAt: null,
  } } });
  assert.match(html, /data-testid="report-suspended-detail"[^>]*>.*마지막 조회 상태 · 관리 보고 정지.*아직 수락된 보고가 없습니다/);
  assert.match(html, /마지막 성공 보고<\/dt><dd>기록 없음/);
  assert.doesNotMatch(html, /첫 보고 대기 중/);
});

test("renders installation identity, frozen report status, ownership, observations and timeline", () => {
  const html = render();
  for (const label of [
    "installation-124", "업무용 기기", "운영실", "서울 사업장 보고 수집 장애", "보고 지연", "마지막 확인 상태",
    "Windows", "0.5.7", "agent", "설비팀", "김담당", "지원 안 함", "권한 부족",
    "사용 불가", "장치 점검 필요", "설치 로그를 확인하세요.", "상태 보고 수신",
  ]) {
    assert.ok(html.includes(label), label);
  }
  assert.ok(html.toLowerCase().includes(`datetime="${observedAt.toLowerCase()}"`));
  assert.match(html, /수집 마지막 확인 · <time dateTime="2026-12-27T00:05:00Z"/i);
  assert.match(html, /마지막 수신<\/dt><dd><time dateTime="2026-12-27T00:00:00Z"/i);
  assert.doesNotMatch(html, /지연이 계속되면|첫 보고 대기 중/);
  assert.match(html, /tabindex="-1"/i);
  assert.ok(html.includes('data-testid="detail"'));
});

for (const [reportState, label, guidance] of [
  ["delayed", "보고 지연", "잠시 후 새 보고가 들어오는지 확인하세요."],
  ["long-unreported", "장기 미보고", "기기 전원, 네트워크 연결, Rete 실행 상태를 확인하세요."],
] as const) {
  test(`renders ${reportState} data as historical and keeps classification history separate`, () => {
    const changedAt = "2026-12-27T01:00:00Z";
    const html = render({
      layout: "page",
      detail: {
        kind: "ready",
        refreshing: false,
        data: {
          ...device,
          reportState,
          collectionOutage: null,
          editVersion: "v2",
          capabilities: [{
            id: "display",
            label: "화면",
            available: { kind: "observed", value: true, observedAt },
          }],
          history: {
            kind: "observed",
            value: [{ receivedAt: changedAt, summary: "담당자 변경" }],
            observedAt: changedAt,
          },
        },
      },
    });
    assert.match(html, /mgmt-detail--page/);
    assert.ok(html.includes(label));
    assert.ok(html.includes(guidance));
    assert.match(html, /이전 보고 데이터/);
    assert.match(html, /마지막 성공 보고<\/dt><dd><time dateTime="2026-12-27T00:00:00Z"/i);
    assert.match(html, /이전 보고의 오류/);
    assert.match(html, /이전 보고의 기능 상태<\/h3>.*<dd>사용 가능으로 보고됨<small/);
    assert.match(html, /<h3>분류 변경 이력<\/h3>.*<time dateTime="2026-12-27T01:00:00Z"[^>]*>[^<]+<\/time><\/small><p>담당자 변경<\/p>/i);
    assert.equal(html.match(/<button\b/g)?.length, 3);
    assert.match(html, /<button\b[^>]* type="button"[^>]* aria-label="기기 상세 닫기"[^>]*>/);
    assert.match(html, /<button\b[^>]* type="button"[^>]*>설치 및 보고 보기<\/button>/);
    const recheck = html.match(/<section\b[^>]*\bmgmt-support-recheck\b[^>]*>.*?<\/section>/)?.[0] ?? "";
    assert.match(recheck, /<button\b[^>]* type="button"[^>]* data-testid="support-recheck"[^>]* disabled=""[^>]*>최신 기기 상태 조회<\/button>/);
    assert.doesNotMatch(recheck, /<(?:a|form|input)\b|권한 부여|실행 승인/);
  });
}

test("distinguishes first report pending from an unconfirmed report state", () => {
  const unreported: DeviceRecord = {
    ...device,
    reportState: "never-reported",
    collectionOutage: null,
    lastReportAt: null,
    os: "unknown",
    version: "",
    capabilities: [],
    profile: { kind: "missing", reason: "not-collected", observedAt: null },
    lastError: { kind: "missing", reason: "not-collected", observedAt: null },
    history: { kind: "missing", reason: "not-collected", observedAt: null },
  };
  const first = render({ detail: { kind: "ready", data: unreported, refreshing: false } });
  assert.match(first, /첫 보고 대기 중.*등록 이후 성공한 보고가 없습니다/);
  assert.match(first, /마지막 성공 보고<\/dt><dd>기록 없음<\/dd>/);
  assert.doesNotMatch(first, /이전 보고 데이터|현재 보고 상태 확인 불가|feature-permission-step/);

  for (const collectionOutage of [null, { site, lastConfirmedAt: null }]) {
    const pending = render({
      detail: { kind: "ready", data: { ...unreported, reportState: "pending", collectionOutage }, refreshing: false },
    });
    assert.match(pending, /판정 보류/);
    assert.match(pending, /현재 보고 상태를 확인할 수 없으며/);
    assert.match(pending, /마지막 수신<\/dt><dd>기록 없음<\/dd>/);
    if (collectionOutage) assert.match(pending, /수집 마지막 확인 · 기록 없음/);
    assert.doesNotMatch(pending, /첫 보고 대기 중|등록 이후 성공한 보고가 없습니다|최초 미보고/);
    assert.equal(pending.includes("서울 사업장 보고 수집 장애"), Boolean(collectionOutage));
  }
});

test("renders a post-confirmation report as the latest receipt while the state stays pending", () => {
  const lastReportAt = "2026-12-27T00:06:00.000Z";
  const html = render({
    detail: {
      kind: "ready",
      refreshing: false,
      data: {
        ...device,
        reportState: "pending",
        lastReportAt,
        version: "0.5.8",
        capabilities: [{
          id: "display",
          label: "화면",
          available: { kind: "observed", value: true, observedAt: lastReportAt },
        }],
      },
    },
  });
  assert.match(html, /판정 보류/);
  assert.match(html, /확인 시점의 기기 상태를 복원할 수 없어 판정을 보류합니다/);
  assert.match(html, /수집 마지막 확인 · <time dateTime="2026-12-27T00:05:00Z"/i);
  assert.match(html, /마지막 수신<\/dt><dd><time dateTime="2026-12-27T00:06:00\.000Z"/i);
  assert.match(html, /보고 버전<\/dt><dd>0\.5\.8<\/dd>/);
  assert.match(html, /최신 수신 보고의 기능 상태<\/h3>.*<dd>사용 가능으로 보고됨<small/);
  assert.doesNotMatch(html, /마지막 확인 상태|이전 보고의 기능 상태|첫 보고 대기 중/);
});

test("distinguishes missing observations from an observed absence of errors", () => {
  const html = render({
    layout: "page",
    detail: {
      kind: "ready",
      refreshing: true,
      data: {
        ...device,
        collectionOutage: null,
        profile: { kind: "missing", reason: "not-collected", observedAt: null },
        lastError: { kind: "observed", value: null, observedAt },
        history: { kind: "observed", value: [], observedAt },
      },
    },
  });
  assert.match(html, /mgmt-detail--page/);
  assert.match(html, /새로고침하는 중/);
  assert.match(html, /미수집/);
  assert.match(html, /보고된 오류 없음/);
  assert.match(html, /기록된 보고 이력 없음/);
  assert.doesNotMatch(html, /보고 수집 장애/);
});

test("renders reported feature reasons and server receipt without granting execution approval", () => {
  for (const [reportedStatus, label] of [
    ["available", "사용 가능으로 보고됨"],
    ["not-included", "빌드 미포함"],
    ["policy-blocked", "정책 차단"],
    ["permission-required", "현장 권한 필요"],
    ["not-applicable", "해당 없음"],
  ] as const) {
    const isControllerHost = reportedStatus === "not-applicable";
    const id = isControllerHost ? "core.host" : "terminal";
    const profile = isControllerHost ? "controller" : "agent";
    const html = render({ detail: { kind: "ready", refreshing: false, data: {
      ...device,
      reportState: "normal",
      collectionOutage: null,
      profile: { kind: "observed", value: profile, observedAt },
      capabilities: [{
        id,
        label: isControllerHost ? "호스트 기능" : "터미널",
        available: { kind: "observed", value: reportedStatus === "available", observedAt },
        reportedStatus,
      }],
    } } });

    const section = html.match(/data-testid="reported-features"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    assert.ok(html.includes(`<dt>프로필</dt><dd>${profile}<small`));
    assert.ok(section.includes(`data-feature-id="${id}"`));
    assert.ok(section.includes(`<dd>${label}<small`));
    assert.match(section, /서버 수신 시각 <time dateTime="2026-12-27T00:00:00Z"/i);
    assert.match(section, /보고된 기능 상태는 기능 실행 승인과 무관합니다/);
    assert.doesNotMatch(section, /<button|warning|role="alert"/);
    if (reportedStatus !== "permission-required") {
      assert.doesNotMatch(section, /feature-permission-step/);
    }
  }
});

test("adds field permission guidance only to supported features with a permission-required report", () => {
  for (const profile of ["agent", "controller"] as const) {
    const expected = [
      ["terminal", "터미널"],
      ["clipboard.text-image", "클립보드"],
    ];
    if (profile === "agent") expected.push(["core.host", "화면"]);
    const html = render({ detail: { kind: "ready", refreshing: false, data: {
      ...device,
      profile: { kind: "observed", value: profile, observedAt },
      capabilities: [
        ...[...expected, ["diagnostic", "진단"]].map(([id, label]) => ({
          id, label,
          available: { kind: "observed", value: false, observedAt } as const,
          reportedStatus: "permission-required" as const,
        })),
        {
          id: "unreported", label: "미보고 기능",
          available: { kind: "missing", reason: "not-collected", observedAt: null },
        },
      ],
    } } });
    const section = html.match(/data-testid="reported-features"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    const rows = new Map([...section.matchAll(/data-feature-id="([^"]+)"[^>]*>(.*?)<\/div>/g)]
      .map(([, id, row]) => [id, row] as const));
    assert.equal(section.match(/data-testid="feature-permission-step"/g)?.length, expected.length);
    for (const [id, label] of expected) {
      const row = rows.get(id) ?? "";
      assert.match(row, /현장 권한 필요<small[^>]*>기기에서 기능에 필요한 권한을 확인하세요\..*feature-permission-step.*<\/small>/);
      const step = row.match(/<span\b[^>]*data-testid="feature-permission-step"[^>]*>([^<]*)<\/span>/)?.[1] ?? "";
      assert.ok(step.includes(label), id);
      assert.match(step, /권한.*확인.*(?:새|다음) 보고.*(?:조회|확인)/);
    }
    assert.match(rows.get("diagnostic") ?? "", /현장 권한 필요/);
    assert.match(rows.get("unreported") ?? "", /미수집/);
    assert.match(section, /보고된 기능 상태는 기능 실행 승인과 무관합니다/);
    assert.doesNotMatch(section, /<(?:button|a|form)\b/);
  }
});

const recentReports = [
  { sequence: 8, receivedAt: "2026-12-27T00:08:00Z", os: "linux", version: "report-" + "x".repeat(121) },
  { sequence: 6, receivedAt: "2026-12-27T00:06:00Z", os: "macos", version: "report-second" },
  { sequence: 5, receivedAt: "2026-12-27T00:05:00Z", os: "windows", version: "report-third" },
  { sequence: 4, receivedAt: "2026-12-27T00:04:00Z", os: "linux", version: "report-fourth" },
] as const satisfies NonNullable<DeviceRecord["recentReports"]>;

test("renders the newest three accepted reports separately from classification history", () => {
  const html = render({
    detail: {
      kind: "ready",
      refreshing: false,
      data: {
        ...device,
        editVersion: "v2",
        recentReports,
        history: { kind: "observed", value: [{ receivedAt: observedAt, summary: "담당자 변경" }], observedAt },
      },
    },
  });
  assert.match(html, /data-testid="recent-reports"[^>]*>.*최근 상태 보고/);
  assert.match(html, /최신 20건.*순번 차이만으로 전송 장애를 판단할 수 없습니다/);
  assert.equal(html.match(/data-testid="report-entry"/g)?.length, 3);
  assert.match(html, /data-testid="toggle-reports" aria-expanded="false" aria-controls="[^"]+"/);
  assert.match(html, /서버 수신 시각<\/dt><dd><time datetime="2026-12-27T00:08:00Z"/i);
  assert.match(html, /순번<\/dt><dd>8<\/dd><dt>운영체제<\/dt><dd>Linux<\/dd><dt>보고 버전<\/dt>/);
  assert.ok(html.includes(recentReports[0].version));
  assert.match(html, /report-second.*report-third/);
  assert.doesNotMatch(html, /report-fourth/);
  assert.match(html, /report-third<\/dd><dt>이전 보고 수신 시각<\/dt><dd><time datetime="2026-12-27T00:04:00Z"[^>]*>[^<]+<\/time><\/dd><dt>수신 간격<\/dt><dd>60초<\/dd>/i);
  assert.match(html, /<h3>분류 변경 이력<\/h3>.*담당자 변경/);
});

function renderReportHistory(overrides: Partial<DeviceRecord>) {
  return render({ detail: {
    kind: "ready",
    refreshing: false,
    data: {
      ...device,
      reportState: "normal",
      collectionOutage: null,
      lastReportAt: observedAt,
      ...overrides,
    },
  } }).match(/data-testid="recent-reports".*?<\/section>/)?.[0] ?? "";
}

const latestReport = { ...recentReports[0], receivedAt: observedAt };
const normalIntervalMessage = /최근 2회 수신 간격 정상/;

test("classifies exact interval boundaries and suppresses delay labels during collection outages", () => {
  for (const [seconds, delay] of [
    [0, null],
    [180, null],
    [180.001, "180초 초과"],
    [900, "180초 초과"],
    [900.001, "900초 초과"],
  ] as const) {
    const previousReport = {
      ...recentReports[1],
      receivedAt: new Date(Date.parse(observedAt) - seconds * 1000).toISOString(),
    };
    const reports = [latestReport, previousReport];
    const html = renderReportHistory({ recentReports: reports });
    assert.ok(html.includes(`<dt>수신 간격</dt><dd>${seconds}초`), String(seconds));
    assert.equal(html.match(/(?:180|900)초 초과/)?.[0] ?? null, delay);
    assert.equal(normalIntervalMessage.test(html), seconds <= 180);
    assert.match(html, /<dt>수신 간격<\/dt><dd>비교 자료 없음/);

    const outage = renderReportHistory({ recentReports: reports, collectionOutage: device.collectionOutage });
    assert.ok(outage.includes(`<dt>수신 간격</dt><dd>${seconds}초`), String(seconds));
    assert.doesNotMatch(outage, /(?:180|900)초 초과|최근 2회 수신 간격 정상/);
  }
});

test("rejects invalid timestamps, time reversals and non-increasing report sequences", () => {
  const previousReport = { ...recentReports[1], receivedAt: observedAt };
  for (const reports of [
    [{ ...latestReport, receivedAt: "invalid" }, previousReport],
    [latestReport, { ...previousReport, receivedAt: "invalid" }],
    [latestReport, { ...previousReport, receivedAt: "2026-12-27T00:00:01Z" }],
    [latestReport, { ...previousReport, sequence: 9 }],
    [latestReport, { ...previousReport, sequence: latestReport.sequence }],
  ]) {
    const html = renderReportHistory({ recentReports: reports });
    assert.match(html, /<dt>수신 간격<\/dt><dd>비교 불가/);
    assert.doesNotMatch(html, normalIntervalMessage);
  }
});

test("rejects calendar rollovers in either receipt and in the latest reception confirmation", () => {
  const latest = { ...latestReport, receivedAt: "2026-03-01T00:01:00Z" };
  const previous = { ...recentReports[1], receivedAt: "2026-03-01T00:00:00Z" };
  const rollover = "2026-02-29T00:01:00.000Z";
  for (const reports of [
    [{ ...latest, receivedAt: rollover }, previous],
    [latest, { ...previous, receivedAt: "2026-02-29T00:00:00Z" }],
  ]) {
    const html = renderReportHistory({ recentReports: reports, lastReportAt: latest.receivedAt });
    assert.ok(html.includes("<dt>수신 간격</dt><dd>비교 불가"));
    assert.doesNotMatch(html, normalIntervalMessage);
    assert.doesNotMatch(html, /2026-02-29/);
  }
  const html = renderReportHistory({ recentReports: [latest, previous], lastReportAt: rollover });
  assert.ok(html.includes("<dt>수신 간격</dt><dd>60초"));
  assert.doesNotMatch(html, normalIntervalMessage);
});

test("accepts leap day UTC receipts with and without milliseconds", () => {
  const html = renderReportHistory({
    recentReports: [
      { ...latestReport, receivedAt: "2024-02-29T00:01:00.125Z" },
      { ...recentReports[1], receivedAt: "2024-02-29T00:00:00Z" },
    ],
    lastReportAt: "2024-02-29T00:01:00.125Z",
  });
  assert.ok(html.includes("<dt>수신 간격</dt><dd>60.125초"));
  assert.match(html, normalIntervalMessage);
});

test("requires a normal current report state and matching latest reception for interval confirmation", () => {
  const reports = [latestReport, { ...recentReports[1], receivedAt: "2026-12-26T23:59:00Z" }];
  for (const overrides of [
    { recentReports: [latestReport] },
    { reportState: "delayed" },
    { lastReportAt: null },
    { lastReportAt: "2026-12-27T00:00:01Z" },
  ] satisfies Partial<DeviceRecord>[]) {
    const html = renderReportHistory({ recentReports: reports, ...overrides });
    assert.ok(html);
    assert.doesNotMatch(html, normalIntervalMessage);
  }
  assert.match(renderReportHistory({ recentReports: reports, lastReportAt: "2026-12-27T00:00:00.000Z" }),
    normalIntervalMessage);
});

test("distinguishes absent and empty report history and allows viewers to see accepted reports", () => {
  const viewer: DeviceRecord = {
    ...device,
    capabilities: [],
    history: { kind: "missing", reason: "forbidden", observedAt: null },
  };
  const legacy = render({ detail: { kind: "ready", data: viewer, refreshing: false } });
  assert.doesNotMatch(legacy, /recent-reports/);
  assert.match(legacy, /<h3>보고 이력<\/h3>권한 부족/);

  for (const reports of [[], recentReports.slice(0, 3)]) {
    const html = render({
      detail: { kind: "ready", data: { ...viewer, recentReports: reports }, refreshing: false },
    });
    assert.match(html, /data-testid="recent-reports"/);
    assert.equal(html.includes("수락된 상태 보고가 없습니다."), reports.length === 0);
    assert.equal(html.match(/data-testid="report-entry"/g)?.length ?? 0, reports.length);
    assert.doesNotMatch(html, /toggle-reports|보고 이력|권한 부족/);
  }
});

test("discards mismatched details and conceals prior data on access loss", () => {
  const mismatched = render({ id: "another-installation" });
  const denied = render({ detail: { kind: "error", error: { status: 403, code: "forbidden" } } });
  const unknown = render({ detail: { kind: "error", error: { status: 404, code: "not-found" } } });
  assert.match(mismatched, /불러오는 중/);
  assert.match(denied, /조회 권한이 없습니다/);
  assert.match(unknown, /조회할 수 있는 기기를 찾지 못했습니다/);
  for (const html of [mismatched, denied, unknown]) {
    assert.doesNotMatch(html, /김담당|installation-124|retry-detail/);
    assert.match(html, /close-detail/);
  }
});

function invokeButton(node: ReactNode, testId: string): boolean {
  return Children.toArray(node).some(child => {
    if (!isValidElement<{ children?: ReactNode; "data-testid"?: string; onClick?: () => void }>(child)) {
      return false;
    }
    if (child.type === "button" && child.props["data-testid"] === testId) {
      assert.ok(child.props.onClick);
      child.props.onClick();
      return true;
    }
    return invokeButton(child.props.children, testId);
  });
}

test("close and detail retry dispatch their respective callbacks", () => {
  const actions: string[] = [];
  const failed = {
    ...props,
    detail: { kind: "error", error: { status: 503, code: "unavailable" } },
    onRetry: () => actions.push("retry"),
    onClose: () => actions.push("close"),
  } satisfies DeviceDetailProps;

  const panel = DeviceDetail(failed);
  assert.ok(invokeButton(panel, "retry-detail"));
  assert.ok(invokeButton(panel, "close-detail"));
  assert.deepEqual(actions, ["retry", "close"]);
});

test("version target uses the last receipt during a collection outage and guides manual verification", () => {
  const target = "2.0.0-".padEnd(90, "x");
  const html = render({ detail: { kind: "ready", refreshing: false, data: {
    ...device, reportState: "pending", versionTarget: { state: "below", target },
  } } });
  const section = html.match(/data-testid="detail-version-target".*?<\/section>/)?.[0] ?? "";
  assert.match(section, /목표 미달/);
  assert.ok(section.includes(target));
  assert.match(section, /보고 버전<\/dt><dd>0\.5\.7<\/dd>/);
  assert.ok(section.includes(`dateTime="${observedAt}"`));
  assert.match(section, /실제 설치 버전은 기기에서 직접 확인하세요/);
  assert.doesNotMatch(section, /<button/);
});

test("version target is hidden for legacy detail and pending with no receipt shows report absence", () => {
  assert.doesNotMatch(render(), /data-testid="detail-version-target"/);
  const html = render({ detail: { kind: "ready", refreshing: false, data: {
    ...device, reportState: "pending", lastReportAt: null, versionTarget: { state: "unknown", target: "2.0.0" },
  } } });
  assert.match(html, /data-testid="detail-version-target".*보고 없음.*보고 버전<\/dt><dd>기록 없음/);
});

test("renders frontend build evidence independently of reported feature availability", () => {
  const receivedAt = "2026-12-27T00:09:00.000Z";
  for (const [profile, terminal, clipboard] of [
    ["full", true, true],
    ["controller", false, true],
    ["agent", true, false],
  ] as const) {
    const html = render({ detail: { kind: "ready", refreshing: false, data: {
      ...device, frontendBuild: { profile, terminal, clipboard, receivedAt },
    } } });
    const section = html.match(/data-testid="frontend-build".*?<\/section>/)?.[0] ?? "";
    assert.ok(section.includes(`<dt>빌드 프로필</dt><dd>${profile}</dd>`));
    assert.ok(section.includes(`data-testid="build-terminal">${terminal ? "포함" : "미포함"}</dd>`));
    assert.ok(section.includes(`data-testid="build-clipboard">${clipboard ? "포함" : "미포함"}</dd>`));
    assert.match(section, /서버 수신 시각<\/dt><dd><time datetime="2026-12-27T00:09:00\.000Z"/i);
    assert.match(section, /실제 권한이나 실행 가능 여부를 확인할 수 없습니다/);
    assert.match(html, /data-testid="reported-features".*권한 부족/);
    assert.doesNotMatch(html, /data-testid="enrollment-history"/);
  }
});

test("renders enrollment events in server order alongside classification history", () => {
  const recordedAt = "2026-12-27T00:12:00Z";
  const kinds = ["reactivated", "retired", "replaced", "moved", "registered", "baseline"] as const;
  const html = render({ detail: { kind: "ready", refreshing: false, data: {
    ...device,
    editVersion: "v2",
    enrollment: {
      generation: 8,
      events: kinds.map((kind, index) => ({ kind, generation: 8 - index, siteId: `site-${index}`, recordedAt })),
    },
  } } });
  const section = html.match(/data-testid="enrollment-history".*?<\/section>/)?.[0] ?? "";
  assert.match(section, /현재 등록 세대<\/dt><dd>8<\/dd>/);
  const entries = [...section.matchAll(/<li><strong>([^<]+)<\/strong>(.*?)<\/li>/g)];
  assert.deepEqual(entries.map(([, label]) => label),
    ["재편입", "퇴역", "세대 교체", "사업장 이동", "최초 등록", "기존 등록 확인"]);
  entries.forEach(([, , fields], index) => {
    assert.ok(fields.includes(`사업장 ID</dt><dd>site-${index}</dd><dt>등록 세대</dt><dd>${8 - index}</dd>`));
    assert.match(fields, /기록 시각<\/dt><dd><time datetime="2026-12-27T00:12:00Z"/i);
  });
  assert.match(html, /분류 변경 이력.*상태 보고 수신/);
  assert.doesNotMatch(html, /data-testid="frontend-build"/);
});

test("hides absent evidence sections and keeps the current generation with an empty event list", () => {
  assert.doesNotMatch(render(), /data-testid="(?:frontend-build|enrollment-history)"/);
  const html = render({ detail: { kind: "ready", refreshing: false, data: {
    ...device, enrollment: { generation: 2, events: [] },
  } } });
  assert.match(html, /data-testid="enrollment-history".*현재 등록 세대<\/dt><dd>2<\/dd>/);
  assert.match(html, /표시할 등록 변경 이력이 없습니다/);
});

test("shows controller-only host guidance only with matching receipt evidence", () => {
  const controllerProfile = { kind: "observed", value: "controller", observedAt } as const;
  const host = {
    id: "core.host",
    label: "호스트",
    available: { kind: "observed", value: false, observedAt },
    reportedStatus: "not-applicable",
  } as const;
  const policy = {
    id: "terminal",
    label: "터미널",
    available: host.available,
    reportedStatus: "policy-blocked",
  } as const;
  const sameInstantDifferentText = "2026-12-27T00:00:00.000Z";
  const cases: readonly {
    name: string;
    overrides: Partial<DeviceRecord>;
    controllerOnly: boolean;
  }[] = [
    { name: "matching receipt", overrides: {}, controllerOnly: true },
    { name: "report suspended", overrides: { reportSuspended: true }, controllerOnly: true },
    { name: "missing receipt", overrides: { lastReportAt: null }, controllerOnly: false },
    { name: "agent profile", overrides: { profile: device.profile }, controllerOnly: false },
    {
      name: "profile receipt differs",
      overrides: { profile: { ...controllerProfile, observedAt: sameInstantDifferentText } },
      controllerOnly: false,
    },
    {
      name: "host receipt differs",
      overrides: { capabilities: [{ ...host, available: { ...host.available, observedAt: sameInstantDifferentText } }, policy] },
      controllerOnly: false,
    },
  ];

  for (const { name, overrides, controllerOnly } of cases) {
    const html = render({ detail: { kind: "ready", refreshing: false, data: {
      ...device, profile: controllerProfile, capabilities: [host, policy], ...overrides,
    } } });
    const section = html.match(/data-testid="reported-features"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    assert.match(section, /data-feature-id="core.host".*해당 없음.*서버 수신 시각/i, name);
    assert.match(section, /data-feature-id="terminal".*정책 차단.*기기에서 현재 정책 설정을 확인하세요/, name);
    const role = /제어 전용 프로필에서는 호스트 기능을 제공하지 않습니다/;
    const support = /기기의 운영체제와 기능 지원 조건을 확인하세요/;
    assert.equal(role.test(section), controllerOnly, name);
    assert.equal(support.test(section), !controllerOnly, name);
    assert.match(html, /보고 수집 장애/, name);
    if (overrides.reportSuspended) assert.match(html, /data-testid="report-suspended-detail"/, name);
  }
});
