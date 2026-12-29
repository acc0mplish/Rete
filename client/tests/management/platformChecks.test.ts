import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, PlatformPreflight } from "../../src/components/management/contracts.ts";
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

const lastReportAt = "2026-12-27T00:00:00Z";
const receivedAt = "2026-12-26T23:59:00Z";
const site = { id: "site-1", label: "서울 사업장" };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-124",
  name: "업무용 기기",
  alias: null,
  site,
  group: null,
  owner: null,
  os: "windows",
  version: "0.5.7",
  lastReportAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
};
const common = { arch: "arm64", requiredMiB: 2048, receivedAt } as const;
const windows: PlatformPreflight = {
  ...common, space: "enough", install: "user", service: "not-applicable",
  tray: "stopped", session: "signed-out",
};

function render(overrides: Partial<DeviceRecord> = {}, refreshing = false) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", data: { ...device, ...overrides }, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

function checks(overrides: Partial<DeviceRecord>) {
  const match = render(overrides).match(/data-testid="platform-checks"[^>]*>(.*?)<\/section>/s);
  assert.ok(match);
  assert.doesNotMatch(match[1], /<button\b/);
  return match[1];
}

test("omits the panel for reports without preflight", () => {
  assert.doesNotMatch(render(), /data-testid="platform-checks"/);
});

test("shows Windows user installation, tray and sign-out separately", () => {
  const html = checks({ preflight: windows });
  assert.match(html, /Windows/);
  assert.match(html, /arm64/);
  assert.match(html, /data-testid="preflight-install">사용자 설치/);
  assert.match(html, /data-testid="preflight-service">해당 없음/);
  assert.match(html, /data-testid="preflight-tray">중지됨/);
  assert.match(html, /data-testid="preflight-session">로그인한 사용자 없음/);
  assert.match(html, /data-testid="preflight-space">충족 · 요구 공간 2048 MiB/);
  assert.ok(html.includes(`dateTime="${receivedAt}"`));
  assert.match(html, /실제 접속 가능 여부는 별도로 확인하세요/);
  assert.doesNotMatch(html, /이전 보고의 점검 결과/);
});

test("distinguishes macOS permissions and relaunch guidance", () => {
  const html = checks({
    os: "macos",
    preflight: { ...common, space: "insufficient", screen: "denied", input: "restart-required" },
  });
  assert.match(html, /macOS/);
  assert.match(html, /data-testid="preflight-screen">허용 안 됨.*화면 기록 권한/s);
  assert.match(html, /<dt>입력 제어<\/dt><dd data-testid="preflight-input">재실행 필요[^]*?입력 제어 권한[^]*?다시 실행/);
  assert.doesNotMatch(html, /<dt>손쉬운 사용<\/dt>/);
  assert.match(html, /data-testid="preflight-space">부족.*여유 공간/s);
});

test("distinguishes Linux sessions, portal approval and blocked input", () => {
  const html = checks({
    os: "linux",
    preflight: { ...common, space: "unknown", session: "wayland", capture: "approval-required", input: "blocked" },
  });
  assert.match(html, /Linux/);
  assert.match(html, /data-testid="preflight-session">Wayland/);
  assert.match(html, /data-testid="preflight-capture">포털 승인 대기.*승인 창/s);
  assert.match(html, /data-testid="preflight-input">차단됨/);
  assert.match(html, /data-testid="preflight-space">미확인/);
  for (const [session, label] of [["x11", "X11"], ["headless", "그래픽 세션 없음"]] as const) {
    const other = checks({
      os: "linux", preflight: { ...common, space: "unknown", session, capture: "unknown", input: "unknown" },
    });
    assert.ok(other.includes(`data-testid="preflight-session">${label}`));
  }
});

test("marks preflight as historical during collection outages or report delays", () => {
  for (const overrides of [
    { collectionOutage: { site, lastConfirmedAt: lastReportAt } },
    { reportState: "delayed" },
    { reportState: "long-unreported" },
  ] as const) {
    assert.match(checks({ ...overrides, preflight: windows }), /이전 보고의 점검 결과/);
  }
});

function unattendedLimit(overrides: Partial<DeviceRecord>) {
  const html = checks(overrides);
  assert.equal(html.match(/data-testid="unattended-limit"/g)?.length, 1);
  const match = html.match(/<p\b(?=[^>]*data-testid="unattended-limit")(?=[^>]*class="mgmt-detail__muted")[^>]*>([^<]+)<\/p>/);
  assert.ok(match);
  assert.match(match[1], /접속 직전/);
  assert.match(match[1], /현장/);
  assert.match(match[1], /정책/);
  assert.match(match[1], /자동.*잠금\s*해제/);
  return match[1];
}

const macos = { ...common, space: "enough", screen: "granted", input: "granted" } as const;
const linux = { ...common, space: "enough", session: "wayland", capture: "available", input: "available" } as const;

const macSupportScope = /data-testid="mac-support-scope"/;
const permissionStates = ["granted", "denied", "unknown", "restart-required"] as const;
const bothGranted = "두 권한 허용 보고 · 잠금 상태와 접속 정책 별도 확인";
const screenPending = "화면 시청·입력 조작 판단 보류";
const inputPending = "화면 기록 허용 보고 · 입력 조작 판단 보류";
const relaunchPending = "재실행 후 판정";
const supportScopeByPermission = [
  [bothGranted, inputPending, inputPending, relaunchPending],
  [screenPending, screenPending, screenPending, relaunchPending],
  [screenPending, screenPending, screenPending, relaunchPending],
  [relaunchPending, relaunchPending, relaunchPending, relaunchPending],
] as const;

for (const [screenIndex, screen] of permissionStates.entries()) {
  for (const [inputIndex, input] of permissionStates.entries()) {
    test(`shows macOS support scope for screen ${screen} and input ${input}`, () => {
      const html = checks({ os: "macos", preflight: { ...macos, screen, input } });
      assert.equal(html.match(/data-testid="mac-support-scope"/g)?.length, 1);
      const scope = html.match(/<p\b(?=[^>]*data-testid="mac-support-scope")(?=[^>]*class="mgmt-detail__muted")[^>]*>([^<]+)<\/p>/);
      assert.equal(scope?.[1], supportScopeByPermission[screenIndex][inputIndex]);
      assert.match(html, /<dt>입력 제어<\/dt><dd data-testid="preflight-input">/);
      assert.match(html, /data-testid="mac-report-next">[^<]*관리자 화면의 동작으로 현장 기기의 로컬 점검이 실행되지 않습니다\./);
    });
  }
}

test("keeps macOS historical guidance without a current support scope", () => {
  for (const overrides of [
    { collectionOutage: { site, lastConfirmedAt: lastReportAt } },
    { reportState: "delayed" },
    { reportState: "long-unreported" },
  ] as const) {
    const html = checks({ ...overrides, os: "macos", preflight: macos });
    assert.match(html, /이전 보고의 점검 결과입니다/);
    assert.match(html, /data-testid="mac-report-next">이전 보고입니다\. 현장 사용자가 현재 앱에서 두 권한을 수동으로 다시 확인하세요\./);
    assert.doesNotMatch(html, macSupportScope);
  }
});

test("omits macOS support scope for other platforms, missing preflight and refresh", () => {
  for (const overrides of [
    { preflight: windows },
    { os: "linux", preflight: linux },
    { preflight: macos },
    { os: "macos", preflight: linux },
  ] as const) {
    assert.doesNotMatch(checks(overrides), macSupportScope);
  }
  assert.doesNotMatch(render({ os: "macos" }), macSupportScope);
  assert.doesNotMatch(render({ os: "macos", preflight: macos }, true), macSupportScope);
});

const windowsService = { ...windows, install: "system", service: "running" } as const;
const waylandWaiting = { ...linux, capture: "approval-required", input: "approval-required" } as const;
const platformDiagnostics = /data-testid="(?:platform-checks|unattended-limit|(?:windows|linux)-report-next|preflight-(?:install|service|tray|session|space|capture|input))"/;
const portalApprovalField = /data-testid="preflight-(?:capture|input)">포털 승인 대기/;

for (const [label, report, field, next] of [
  ["Windows service", { preflight: windowsService }, /data-testid="preflight-service">실행 중/, "windows-report-next"],
  ["Linux Wayland", { os: "linux", preflight: waylandWaiting }, portalApprovalField, "linux-report-next"],
] as const) {
  test(`hides ${label} diagnostics during detail refresh and restores them when settled`, () => {
    function assertVisible(html: string) {
      assert.match(html, /data-testid="platform-checks"/);
      assert.match(html, /data-testid="unattended-limit"/);
      assert.ok(html.includes(`data-testid="${next}"`));
      assert.match(html, field);
    }

    assertVisible(render(report));
    const refreshing = render(report, true);
    assert.match(refreshing, /role="status">기기 상세를 새로고침하는 중입니다/);
    assert.doesNotMatch(refreshing, platformDiagnostics);
    const settled = render(report);
    assert.doesNotMatch(settled, /기기 상세를 새로고침하는 중입니다/);
    assertVisible(settled);
  });
}

test("omits stale Wayland diagnostics when the refreshed report omits preflight", () => {
  assert.match(render({ os: "linux", preflight: waylandWaiting }), portalApprovalField);
  assert.doesNotMatch(render({ os: "linux", preflight: waylandWaiting }, true), platformDiagnostics);
  assert.doesNotMatch(render({ os: "linux" }), platformDiagnostics);
});

test("shows current X11 fields and guidance after refreshing a Wayland report", () => {
  assert.match(render({ os: "linux", preflight: waylandWaiting }), portalApprovalField);
  assert.doesNotMatch(render({ os: "linux", preflight: waylandWaiting }, true), platformDiagnostics);
  const report = { os: "linux", preflight: { ...linux, session: "x11" } } as const;
  const html = checks(report);
  assert.match(html, /data-testid="preflight-session">X11/);
  assert.match(html, /data-testid="preflight-capture">사용 가능으로 보고됨/);
  assert.match(html, /data-testid="preflight-input">사용 가능으로 보고됨/);
  assert.doesNotMatch(html, portalApprovalField);
  const guidance = unattendedLimit(report);
  assert.match(guidance, /X11/);
  assert.doesNotMatch(guidance, /Wayland/);
});

test("distinguishes Windows service and installation reports from unattended support", () => {
  const system = unattendedLimit({ preflight: { ...windows, install: "system", service: "running" } });
  const stopped = unattendedLimit({ preflight: { ...windows, install: "system", service: "stopped" } });
  const user = unattendedLimit({ preflight: windows });
  const unknown = unattendedLimit({ preflight: { ...windows, install: "unknown", service: "unknown" } });
  assert.match(system, /시스템 설치.*서비스.*실행/);
  assert.match(stopped, /시스템 설치.*서비스.*중지/);
  assert.match(user, /사용자(?:별)? 설치/);
  assert.match(unknown, /설치.*미확인|미확인.*설치/);
  for (const guidance of [system, stopped, user, unknown]) {
    assert.match(guidance, /로그인 전/);
    assert.match(guidance, /잠금/);
    assert.match(guidance, /UAC.*보안/);
    assert.match(guidance, /보고.*(?:없|불가)/);
  }
});

test("explains macOS and Linux unattended limits despite favorable reports", () => {
  const mac = unattendedLimit({ os: "macos", preflight: macos });
  assert.match(mac, /로그인 전/);
  assert.match(mac, /잠긴 세션|잠금/);
  assert.match(mac, /권한.*(?:없|불가)/);
  assert.doesNotMatch(mac, /UAC|그래픽 로그인/);

  const wayland = unattendedLimit({ os: "linux", preflight: linux });
  const x11 = unattendedLimit({ os: "linux", preflight: { ...linux, session: "x11" } });
  assert.match(wayland, /Wayland/);
  assert.match(x11, /X11/);
  for (const guidance of [wayland, x11]) {
    assert.match(guidance, /그래픽.*로그인/);
    assert.match(guidance, /잠긴 세션|잠금/);
    assert.doesNotMatch(guidance, /UAC/);
  }
});

test("calls for a fresh check when unattended guidance uses a historical report", () => {
  for (const overrides of [
    { preflight: windows },
    { os: "macos", preflight: macos },
    { os: "linux", preflight: linux },
  ] as const) {
    assert.doesNotMatch(unattendedLimit(overrides), /이전 보고/);
    const historical = unattendedLimit({ ...overrides, reportState: "delayed" });
    assert.match(historical, /이전 보고/);
    assert.match(historical, /최신|다시|재확인/);
  }
});

test("omits unattended guidance without an OS-matched preflight", () => {
  assert.doesNotMatch(render(), /data-testid="unattended-limit"/);
  for (const overrides of [
    { preflight: macos },
    { os: "macos", preflight: linux },
    { os: "linux", preflight: windows },
  ] as const) {
    assert.doesNotMatch(checks(overrides), /data-testid="unattended-limit"/);
  }
});
