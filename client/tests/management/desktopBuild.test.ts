import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DesktopBuild, DeviceRecord } from "../../src/components/management/contracts.ts";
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

const build: DesktopBuild = {
  schemaVersion: 1, version: "1.2.3-rc.1+build", os: "macos", profile: "controller",
  terminalExcluded: true, microphoneExcluded: false, receivedAt: "2026-12-28T00:00:00.000Z",
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "pc_1", name: "업무용 기기", alias: null, site: { id: "site-1", label: "서울 사업장" },
  group: null, owner: null, os: build.os, version: build.version, lastReportAt: build.receivedAt,
  reportState: "normal", collectionOutage: null, profile: missing, capabilities: [], lastError: missing, history: missing,
};

function render(data: DeviceRecord): string {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing: false },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

test("device detail labels the desktop file evidence, flags, receipt and limits", () => {
  const section = render({ ...device, desktopBuild: build })
    .match(/<section[^>]*data-testid="desktop-build"[^>]*>.*?<\/section>/)?.[0];
  assert.ok(section);
  const heading = section.match(/<h3 id="([^"]+)">데스크톱 빌드 근거/)?.[1];
  assert.ok(heading && section.includes(`aria-labelledby="${heading}"`));
  for (const value of [build.version, "macOS", build.profile]) {
    assert.ok(section.includes(`<dd>${value}</dd>`));
  }
  assert.match(section, /터미널 제외 플래그<\/dt><dd>설정됨<\/dd>/);
  assert.match(section, /마이크 제외 플래그<\/dt><dd>설정 안 됨<\/dd>/);
  assert.ok(section.includes(`dateTime="${build.receivedAt}"`));
  assert.match(section, /기능 포함을 보장하지 않습니다/);
  assert.match(section, /서명, 실행 상태, 설치본 동일성, 권한을 확인할 수 없습니다/);
});

test("legacy reports and web build evidence do not render a desktop build section", () => {
  assert.doesNotMatch(render(device), /data-testid="desktop-build"/);
  const html = render({
    ...device,
    frontendBuild: { profile: "full", terminal: true, clipboard: true, receivedAt: build.receivedAt },
  });
  assert.match(html, /data-testid="frontend-build"/);
  assert.doesNotMatch(html, /data-testid="desktop-build"/);
});
