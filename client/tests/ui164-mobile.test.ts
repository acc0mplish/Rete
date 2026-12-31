import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mobileRoleDetailFromDevice, mobileRoleDetailFromValue } from "../management/mobileRole.ts";
import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
type DetailModule = typeof import("../src/components/management/DeviceDetail.tsx");
let DeviceDetail: DetailModule["DeviceDetail"];

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    oxc: { jsx: { runtime: "automatic" } },
  });
  const component: DetailModule = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx");
  DeviceDetail = component.DeviceDetail;
});

after(async () => { await vite?.close(); });

const observedAt = "2026-12-27T00:00:00Z";
const site = { id: "site-1", label: "서울 사업장" };
const baseDevice: DeviceRecord = {
  id: "mobile-device-1",
  name: "모바일 업무 기기",
  alias: null,
  site,
  group: null,
  owner: null,
  os: "windows",
  version: "0.5.7",
  lastReportAt: observedAt,
  reportState: "normal",
  collectionOutage: null,
  profile: { kind: "observed", value: "agent", observedAt },
  capabilities: [],
  lastError: { kind: "observed", value: null, observedAt },
  history: { kind: "observed", value: [], observedAt },
};
const lastSeenAt = Date.UTC(2026, 11, 30, 12, 34, 56);
const androidShare = {
  organizationId: "org",
  siteId: site.id,
  deviceId: baseDevice.id,
  generation: 2,
  observationEpoch: 1,
  sequence: 4,
  platform: "android",
  role: "share",
  display: "active",
  input: "enabled",
  lastSeenAt,
  delayed: false,
};

function render(mobile?: unknown, overrides: Record<string, unknown> = {}) {
  const device = { ...baseDevice, enrollment: { generation: 2, events: [] }, ...overrides };
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", refreshing: false, data: device },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
    ...(mobile === undefined ? {} : { mobileRole: mobile }),
  } as Parameters<typeof DeviceDetail>[0]));
}

test("device detail without mobile reporting keeps the existing layout", () => {
  const html = render();
  assert.doesNotMatch(html, /device-mobile-role|data-testid="mobile-role"/);
});

test("carried Android share reports observed input readiness and generation binding", () => {
  const html = render(undefined, { mobileRole: androidShare });
  assert.match(html, /data-testid="device-mobile-role"/);
  assert.match(html, /data-state="accepted"/);
  assert.match(html, /data-role="share"/);
  assert.match(html, /data-display="active"/);
  assert.match(html, /data-input="enabled"/);
  assert.match(html, /입력 허용/);
  assert.match(html, /Android/);
});

test("carried iOS share is always view-only even when input says enabled", () => {
  const html = render({ ...androidShare, platform: "ios", input: "enabled" });
  assert.match(html, /data-state="accepted"/);
  assert.match(html, /data-input="view-only"/);
  assert.match(html, /보기 전용/);
  assert.doesNotMatch(html, /Input enabled|입력 허용/);
});

test("stale or delayed reports do not present input as enabled", () => {
  for (const change of [
    { display: "stale", delayed: true },
    { display: "active", delayed: true },
    { display: "stale", delayed: false },
  ]) {
    const html = render({ ...androidShare, ...change });
    assert.match(html, /data-state="accepted"/);
    assert.match(html, /data-input="unknown"/);
    assert.match(html, /입력 상태 알 수 없음/);
    assert.doesNotMatch(html, /입력 허용/);
  }
});

test("uncollected mobile observation is shown as unavailable, never as enabled input", () => {
  const html = render(null);
  assert.match(html, /data-testid="device-mobile-role"/);
  assert.match(html, /data-state="cleared"/);
  assert.match(html, /data-reason="unavailable"/);
  assert.match(html, /이 기기에 반환된 모바일 역할이 없습니다/);
  assert.doesNotMatch(html, /data-role=|data-input=|입력 허용|입력 사용 안 함/);
});

test("a report for another device or enrollment generation is cleared", () => {
  for (const mobile of [
    { ...androidShare, deviceId: "other-device" },
    { ...androidShare, generation: 1 },
    { ...androidShare, siteId: "other-site" },
  ]) {
    const html = render(mobile);
    assert.match(html, /data-reason="unmatched"/);
    assert.doesNotMatch(html, /data-role=|data-device-id=|입력 허용/);
  }
});

test("wrapped scope denial clears the role and a matching scope renders it", () => {
  const scope = {
    organizationId: "org", siteId: site.id, deviceId: baseDevice.id,
    generation: 2, observationEpoch: 1, allowed: true,
  };
  const accepted = render({ dto: androidShare, scope });
  assert.match(accepted, /data-state="accepted"/);
  assert.match(accepted, /data-input="enabled"/);
  const denied = render({ dto: androidShare, scope: { ...scope, allowed: false } });
  assert.match(denied, /data-state="cleared"/);
  assert.match(denied, /data-reason="denied"/);
  assert.match(denied, /현재 범위에서 볼 수 있는 모바일 역할이 없습니다/);
  assert.doesNotMatch(denied, /data-input=|입력 허용/);
});

test("wrapped scope conflicting with the device is rejected, never allowed", () => {
  const scope = {
    organizationId: "org", siteId: site.id, deviceId: baseDevice.id,
    generation: 2, observationEpoch: 1, allowed: true,
  };
  for (const conflict of [
    { ...scope, organizationId: "other-org" },
    { ...scope, siteId: "other-site" },
    { ...scope, deviceId: "other-device" },
    { ...scope, generation: 1 },
  ]) {
    const html = render({ dto: androidShare, scope: conflict });
    assert.doesNotMatch(html, /data-state="accepted"/);
    assert.match(html, /data-reason="(?:unmatched|denied)"/);
    assert.doesNotMatch(html, /data-input=|입력 허용/);
  }
  const deviceOrg = render({ dto: androidShare, scope }, { organizationId: "device-org" });
  assert.doesNotMatch(deviceOrg, /data-state="accepted"/);
  assert.match(deviceOrg, /data-reason="(?:unmatched|denied)"/);
  assert.doesNotMatch(deviceOrg, /data-input=|입력 허용/);
});

test("host prop overrides the device field and invalid payloads are not accepted", () => {
  const html = render({ ...androidShare, role: "controller", display: "not-applicable" }, {
    mobileRole: androidShare,
  });
  assert.match(html, /data-role="controller"/);
  assert.match(html, /data-input="enabled"/);
  const invalid = render({ ...androidShare, sequence: 0 });
  assert.match(invalid, /data-reason="unmatched"/);
  assert.doesNotMatch(invalid, /data-input=|입력 허용/);
});

test("mobile role detail helper distinguishes absent fields from carried null", () => {
  assert.equal(mobileRoleDetailFromDevice(baseDevice), null);
  assert.equal(mobileRoleDetailFromDevice({ ...baseDevice, mobileRole: null })?.dto, null);
  const detail = mobileRoleDetailFromDevice({ ...baseDevice, enrollment: { generation: 2 }, mobileRole: androidShare });
  assert.equal(detail?.scope.deviceId, baseDevice.id);
  assert.equal(detail?.scope.generation, 2);
  assert.equal(detail?.scope.allowed, true);
  const deviceOrg = mobileRoleDetailFromDevice({ ...baseDevice, organizationId: "device-org", mobileRole: androidShare });
  assert.equal(deviceOrg?.scope.organizationId, "device-org");
  assert.equal(mobileRoleDetailFromValue(baseDevice, "invalid")?.dto, "invalid");
});
