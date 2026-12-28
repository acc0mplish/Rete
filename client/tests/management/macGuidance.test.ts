import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceOs, PlatformPreflight } from "../../src/components/management/contracts.ts";
import type { PlatformChecks as PlatformChecksComponent } from "../../src/components/management/PlatformChecks.tsx";

let vite: ViteDevServer | undefined;
let PlatformChecks: typeof PlatformChecksComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ PlatformChecks } = await vite.ssrLoadModule("/src/components/management/PlatformChecks.tsx"));
});

after(async () => {
  await vite?.close();
});

const common = { arch: "arm64", space: "enough", requiredMiB: 2048, receivedAt: "2026-12-26T23:59:00Z" } as const;
const mac = { ...common, screen: "granted", input: "granted" } as const;

function render(os: DeviceOs, preflight: PlatformPreflight, historical = false) {
  return renderToStaticMarkup(createElement(PlatformChecks, {
    os, preflight, historical, receivedAt: preflight.receivedAt,
  }));
}

test("separates the last received macOS report from the running app's manual check", () => {
  const html = render("macos", mac);
  const guidance = html.match(/data-testid="mac-local-guidance"[^>]*>(.*?)<\/div>/s)?.[1];
  assert.ok(guidance);
  assert.match(guidance, /마지막으로 수신한 보고/);
  assert.match(guidance, /실행 중인 Rete 앱의 설정 → 이 기기/);
  assert.match(guidance, /조직에 자동 보고되지 않습니다/);
  assert.match(guidance, /무인 지원 가능 여부를 판단할 수 없습니다/);
  assert.match(guidance, /두 권한이 허용된 것으로 보고됐어도.*현장에서 다시 확인/);
  assert.doesNotMatch(html, /<button\b|이전 보고의 점검 결과/);
});

test("preserves historical statuses without asserting a current relaunch requirement", () => {
  const html = render("macos", { ...mac, screen: "unknown", input: "restart-required" }, true);
  assert.match(html, /이전 보고의 점검 결과/);
  assert.match(html, /현재 상태는 현장에서 다시 확인해야 합니다/);
  assert.match(html, /data-testid="preflight-screen">미확인/);
  assert.match(html, /data-testid="preflight-input">재실행 필요<small[^>]*>보고에 기록된 상태입니다/);
  assert.match(html, /현재 앱을 다시 실행해야 하는지는 이 보고로 판단할 수 없습니다/);
  assert.doesNotMatch(html, /두 권한이 허용된 것으로 보고/);
});

test("guides users to check system settings only if the app still reports denial", () => {
  const html = render("macos", { ...mac, screen: "denied" });
  assert.match(html, /data-testid="preflight-screen">허용 안 됨<small[^>]*>현장에서 실행 중인 Rete 앱의 화면 기록 권한을 다시 확인/);
  assert.match(html, /다시 확인하세요\. 앱에서 여전히 미확인으로 표시되면 시스템 설정 → 개인정보 보호 및 보안/);
  assert.doesNotMatch(html, /허용하세요|권한을 부여하세요|두 권한이 허용된 것으로 보고/);
});

const reportGuidance = {
  granted: {
    granted: /^두 권한이 허용/,
    denied: /^현장 사용자가 입력/,
    "restart-required": /재실행/,
    unknown: /^현장 사용자가 입력/,
  },
  denied: {
    granted: /화면 기록/,
    denied: /화면 기록/,
    "restart-required": /재실행/,
    unknown: /화면 기록/,
  },
  "restart-required": {
    granted: /재실행/,
    denied: /재실행/,
    "restart-required": /재실행/,
    unknown: /재실행/,
  },
  unknown: {
    granted: /화면 기록/,
    denied: /화면 기록/,
    "restart-required": /재실행/,
    unknown: /화면 기록/,
  },
} satisfies Record<Extract<PlatformPreflight, { screen: string }>["screen"],
  Record<Extract<PlatformPreflight, { screen: string }>["input"], RegExp>>;

const statuses = Object.keys(reportGuidance) as (keyof typeof reportGuidance)[];

for (const screen of statuses) {
  for (const input of statuses) {
    for (const historical of [false, true]) {
      const report = historical ? "historical" : "current";
      test(`shows read-only ${report} macOS guidance for screen=${screen}, input=${input}`, () => {
        const html = render("macos", { ...mac, screen, input }, historical);
        const guidance = html.match(/data-testid="mac-local-guidance"[^>]*>(.*?)<\/div>/s)?.[1];
        assert.ok(guidance);
        const next = guidance.match(/<p\b[^>]*data-testid="mac-report-next"[^>]*>(.*?)<\/p>/s)?.[1];
        assert.ok(next);
        assert.match(next, historical ? /^이전 보고/ : reportGuidance[screen][input]);
        assert.match(next, /수동으로 다시 확인/);
        assert.match(next, /관리자 화면의 동작으로.*로컬 점검이 실행되지 않습니다/);
        assert.doesNotMatch(html, /<(?:button|a)\b|\brole="(?:button|link)"/i);
      });
    }
  }
}

test("omits macOS local guidance from Windows and Linux preflight", () => {
  const windows = render("windows", {
    ...common, install: "system", service: "running", tray: "running", session: "active",
  });
  const linux = render("linux", { ...common, session: "wayland", capture: "available", input: "blocked" });
  for (const html of [windows, linux]) {
    assert.doesNotMatch(html, /mac-local-guidance|mac-report-next|조직에 자동 보고되지 않습니다/);
  }
});
