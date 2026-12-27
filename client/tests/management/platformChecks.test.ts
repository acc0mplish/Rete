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

function render(overrides: Partial<DeviceRecord> = {}) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", data: { ...device, ...overrides }, refreshing: false },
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
  assert.match(html, /data-testid="preflight-input">재실행 필요.*손쉬운 사용 권한.*다시 실행/s);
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
