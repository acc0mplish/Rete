import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BulkPreflightPage, DeviceOs, PlatformPreflight } from "../../src/components/management/contracts.ts";
import type { BulkPreflightResults as Results } from "../../src/components/management/BulkPreflight.tsx";
import type { PlatformChecks as Checks } from "../../src/components/management/PlatformChecks.tsx";

let vite: ViteDevServer | undefined;
let BulkPreflightResults: typeof Results;
let PlatformChecks: typeof Checks;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ BulkPreflightResults } = await vite.ssrLoadModule("/src/components/management/BulkPreflight.tsx"));
  ({ PlatformChecks } = await vite.ssrLoadModule("/src/components/management/PlatformChecks.tsx"));
});

after(async () => {
  await vite?.close();
});

const common = { arch: "x64", space: "enough", requiredMiB: 256, receivedAt: "2026-12-29T00:00:00.000Z" } as const;
const user = { ...common, install: "user", service: "not-applicable", tray: "running", session: "active" } as const;
const system = { ...common, install: "system", service: "stopped", tray: "stopped", session: "signed-out" } as const;
const wayland = { ...common, session: "wayland", capture: "approval-required", input: "approval-required" } as const;
const mac = { ...common, arch: "arm64", screen: "granted", input: "granted" } as const;

function assertReadOnly(html: string) {
  assert.doesNotMatch(html, /<(?:button|a|form|input|select)\b|\brole="(?:button|link)"/i);
}

function guidance(html: string, os: "windows" | "linux") {
  const next = html.match(new RegExp(`<p\\b[^>]*data-testid="${os}-report-next"[^>]*>(.*?)</p>`, "s"))?.[1];
  assert.ok(next, `${os} report guidance`);
  assert.match(next, os === "windows" ? /수동 점검용.*자동 권한 상승이나 복구를 실행하지 않습니다/
    : /무인 지원 가능 여부를 판단할 수 없습니다/);
  return next;
}

function renderChecks(os: DeviceOs, preflight: PlatformPreflight, historical = false) {
  const html = renderToStaticMarkup(createElement(PlatformChecks, {
    os, preflight, historical, receivedAt: preflight.receivedAt,
  }));
  assertReadOnly(html);
  assert.match(html, /실제 접속 가능 여부는 별도로 확인/);
  return html;
}

test("renders platform signal counts and row labels from current reports without fetching", t => {
  const page: BulkPreflightPage = {
    scopeRevision: "scope-1",
    asOf: "2026-12-29T00:01:00.000Z",
    items: [
      { id: "user", generation: 1, os: "windows", status: "enough", preflight: user },
      { id: "system", generation: 1, os: "windows", status: "enough", preflight: system },
      { id: "wayland", generation: 1, os: "linux", status: "enough", preflight: wayland },
      { id: "blocked", generation: 1, os: "linux", status: "enough",
        preflight: { ...wayland, capture: "blocked", input: "blocked" } },
      { id: "stale", generation: 1, os: "linux", status: "stale", preflight: null },
      { id: "x11-blocked", generation: 1, os: "linux", status: "enough",
        preflight: { ...wayland, session: "x11", capture: "blocked", input: "available" } },
      { id: "mac-denied", generation: 1, os: "macos", status: "enough",
        preflight: { ...mac, screen: "denied", input: "restart-required" } },
      { id: "mac-restart", generation: 1, os: "macos", status: "enough",
        preflight: { ...mac, screen: "restart-required", input: "unknown" } },
      { id: "mac-unknown", generation: 1, os: "macos", status: "enough",
        preflight: { ...mac, screen: "unknown", input: "denied" } },
      { id: "mac-granted", generation: 1, os: "macos", status: "enough", preflight: mac },
      { id: "mac-screen-only", generation: 1, os: "macos", status: "enough",
        preflight: { ...mac, screen: "denied" } },
      { id: "win-unknown", generation: 1, os: "windows", status: "enough",
        preflight: { ...user, install: "unknown", service: "unknown", tray: "unknown", session: "unknown" } },
      { id: "linux-unknown", generation: 1, os: "linux", status: "enough",
        preflight: { ...wayland, session: "unknown", capture: "unknown", input: "unknown" } },
      { id: "never-reported", generation: 1, os: "windows", status: "never", preflight: null },
    ],
  };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => assert.fail("SSR requested fresh data"));
  const html = renderToStaticMarkup(createElement(BulkPreflightResults, { page }));
  assert.equal(fetchMock.mock.callCount(), 0);
  const filter = html.match(/<select\b[^>]*data-testid="bulk-preflight-signal"[^>]*>(.*?)<\/select>/s)?.[1];
  assert.ok(filter);
  const options = [...filter.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)];
  assert.deepEqual(options.map(([, value, , label]) => [value, label]), [
    ["all", "전체 (14대)"],
    ["userInstall", "윈도우 사용자별 설치 (1대)"],
    ["service", "윈도우 서비스 중지 또는 없음 (1대)"],
    ["tray", "윈도우 트레이 중지 (1대)"],
    ["signedOut", "윈도우 로그아웃 (1대)"],
    ["portalCapture", "Wayland 화면 캡처 승인 대기 (1대)"],
    ["portalInput", "Wayland 입력 승인 대기 (1대)"],
    ["blocked", "리눅스 화면 캡처 또는 입력 차단 (2대)"],
    ["headless", "리눅스 헤드리스 (0대)"],
    ["macScreenDenied", "macOS 화면 기록 허용 안 됨 (2대)"],
    ["macScreenRestart", "macOS 화면 기록 재실행 필요 (1대)"],
    ["macScreenUnknown", "macOS 화면 기록 미확인 (1대)"],
    ["macInputDenied", "macOS 입력 제어 허용 안 됨 (1대)"],
    ["macInputRestart", "macOS 입력 제어 재실행 필요 (1대)"],
    ["macInputUnknown", "macOS 입력 제어 미확인 (1대)"],
    ["winInstallUnknown", "윈도우 설치 범위 미확인 (1대)"],
    ["winServiceUnknown", "윈도우 서비스 미확인 (1대)"],
    ["winTrayUnknown", "윈도우 트레이 미확인 (1대)"],
    ["winSessionUnknown", "윈도우 로그인 세션 미확인 (1대)"],
    ["linuxSessionUnknown", "리눅스 그래픽 세션 미확인 (1대)"],
    ["linuxCaptureUnknown", "리눅스 화면 캡처 미확인 (1대)"],
    ["linuxInputUnknown", "리눅스 입력 미확인 (1대)"],
  ]);
  assert.deepEqual(options.filter(([, , attrs]) => attrs.includes('selected=""')).map(([, value]) => value), ["all"]);
  const [controls, ...rows] = html.split('data-testid="bulk-preflight-row"');
  const controlText = controls.replace(/<[^>]+>/g, " ");
  assert.match(controlText, /전체 조회 결과 기준.*한 기기를 여러 항목에 집계/);
  assert.match(controlText, /사용자.*설치.*서비스 장애/);
  assert.match(controlText, /포털 승인이?.*중계/);
  const hintId = html.match(/<select\b[^>]*data-testid="bulk-preflight-signal"[^>]*aria-describedby="([^"]+)"/)?.[1];
  assert.ok(hintId);
  const hint = [...controls.matchAll(/<p id="([^"]+)">([^<]+)<\/p>/g)].find(([, id]) => id === hintId)?.[2];
  assert.ok(hint);
  assert.match(hint, /재실행 필요.*보고 시점.*현재 권한.*실제 동작.*보장하지 않/);
  assert.match(controls, /data-testid="bulk-preflight-unknown-summary"[^>]*>\s*플랫폼 항목 미확인 4대/);
  assert.match(controlText, /필터 결과 14대/);
  assert.equal(rows.length, page.items.length);
  const signals = rows.map((row, index) => {
    assert.ok(row.includes(`<dd>${page.items[index].id}</dd>`));
    const labels = row.match(/<dt>플랫폼 점검 항목<\/dt>\s*<dd data-testid="bulk-preflight-row-signals">([^<]+)<\/dd>/)?.[1];
    assert.equal(row.includes('data-testid="bulk-preflight-row-signals"'), labels !== undefined);
    assert.equal(row.includes("<dt>플랫폼 점검 항목</dt>"), labels !== undefined);
    return labels?.split(" · ") ?? [];
  });
  assert.deepEqual(signals, [
    ["윈도우 사용자별 설치"],
    ["윈도우 서비스 중지 또는 없음", "윈도우 트레이 중지", "윈도우 로그아웃"],
    ["Wayland 화면 캡처 승인 대기", "Wayland 입력 승인 대기"],
    ["리눅스 화면 캡처 또는 입력 차단"],
    [],
    ["리눅스 화면 캡처 또는 입력 차단"],
    ["macOS 화면 기록 허용 안 됨", "macOS 입력 제어 재실행 필요"],
    ["macOS 화면 기록 재실행 필요", "macOS 입력 제어 미확인"],
    ["macOS 화면 기록 미확인", "macOS 입력 제어 허용 안 됨"],
    [],
    ["macOS 화면 기록 허용 안 됨"],
    ["윈도우 설치 범위 미확인", "윈도우 서비스 미확인", "윈도우 트레이 미확인", "윈도우 로그인 세션 미확인"],
    ["리눅스 그래픽 세션 미확인", "리눅스 화면 캡처 미확인", "리눅스 입력 미확인"],
    [],
  ]);
  assert.match(guidance(rows[0], "windows"), /로그인.*트레이/);
  assert.match(guidance(rows[2], "linux"), /화면 캡처.*입력/);
  assert.doesNotMatch(rows[4], /data-testid="(?:linux-report-next|platform-checks)"/);
  assert.match(rows[13], /미보고/);
  rows.forEach(assertReadOnly);
});

test("shows Windows guidance for user installation, system service and unknown scope", () => {
  const userNext = guidance(renderChecks("windows", user), "windows");
  assert.match(userNext, /서비스 장애/);
  assert.match(userNext, /로그인.*트레이/);
  for (const service of ["stopped", "missing"] as const) {
    assert.match(guidance(renderChecks("windows", { ...system, service }), "windows"), /관리자.*확인/);
  }
  assert.match(guidance(renderChecks("windows", { ...user, install: "unknown", service: "unknown" }), "windows"),
    /설치 범위.*확인/);
});

test("shows independent Wayland approval guidance and distinguishes blocked, headless and X11", () => {
  for (const [capture, input, expected, absent] of [
    ["approval-required", "available", /화면 캡처[^.]*승인/, /입력[^.]*승인/],
    ["available", "approval-required", /입력[^.]*승인/, /화면 캡처[^.]*승인/],
  ] as const) {
    const next = guidance(renderChecks("linux", { ...wayland, capture, input }), "linux");
    assert.match(next, expected);
    assert.doesNotMatch(next, absent);
    assert.match(next, /중계/);
  }
  assert.match(guidance(renderChecks("linux", { ...wayland, capture: "blocked", input: "blocked" }), "linux"), /차단/);
  for (const [session, expected] of [["headless", /그래픽 세션/], ["x11", /X11/]] as const) {
    const next = guidance(renderChecks("linux", { ...wayland, session, capture: "unknown", input: "unknown" }), "linux");
    assert.match(next, expected);
    assert.doesNotMatch(next, /(?:화면 캡처|입력 제어) 포털 승인 대기 중/);
  }
});

test("labels historical reports and directs admins to current on-site checks", () => {
  for (const [os, preflight] of [["windows", system], ["linux", wayland]] as const) {
    const html = renderChecks(os, preflight, true);
    assert.match(html, /이전 보고의 점검 결과/);
    const next = guidance(html, os);
    assert.match(next, /이전 보고/);
    assert.match(next, /현재.*현장|현장.*현재/);
    assert.match(next, /확인/);
  }
});
