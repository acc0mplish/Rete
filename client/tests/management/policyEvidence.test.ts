import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, PolicyEvidence } from "../../src/components/management/contracts.ts";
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

const evidenceMarker = 'data-testid="policy-evidence"';

function evidenceSection(html: string) {
  const section = html.match(/<section[^>]*data-testid="policy-evidence"[^>]*>.*?<\/section>/)?.[0];
  assert.ok(section);
  return section;
}

test("renders both reported policy settings after the feature states", () => {
  const html = render({ ...device, policyEvidence: evidence });
  const featureIndex = html.indexOf('data-testid="reported-features"');
  assert.ok(featureIndex >= 0 && featureIndex < html.indexOf(evidenceMarker));
  const section = evidenceSection(html);
  assert.match(section, /<h4>터미널<\/h4>.*로컬 설정<\/dt><dd>허용<\/dd>.*유효 설정<\/dt><dd>승인 필요<\/dd>.*정책 버전<\/dt><dd>9<\/dd>/);
  assert.match(section, /<h4>텍스트·이미지 클립보드<\/h4>.*로컬 설정<\/dt><dd>거부<\/dd>.*유효 설정<\/dt><dd>거부<\/dd>.*정책 버전<\/dt><dd>13<\/dd>/);
  const kst = new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
  }).format(new Date(receivedAt));
  assert.equal(section.split(`<time dateTime="${receivedAt}">${kst} KST</time>`).length - 1, 2);
  assert.match(section, /기기가 보고한 설정입니다.*실제 정책 집행이나 기능 실행 권한을 보장하지 않습니다/);
});

test("renders unconfirmed modules without fabricating settings or receipt times", () => {
  const partial = evidenceSection(render({
    ...device, policyEvidence: { ...evidence, terminal: null },
  }));
  assert.match(partial, /<h4>터미널<\/h4><p[^>]*>미확인<\/p>/);
  assert.match(partial, /<h4>텍스트·이미지 클립보드<\/h4>.*정책 버전<\/dt><dd>13<\/dd>/);

  const unknown = evidenceSection(render({
    ...device, policyEvidence: { terminal: null, "clipboard.text-image": null },
  }));
  assert.equal(unknown.split("미확인").length - 1, 2);
  assert.doesNotMatch(unknown, /정책 버전|<time/);
});

test("hides policy evidence during refresh and when the field is absent", () => {
  const refreshing = render({ ...device, policyEvidence: evidence }, true);
  assert.match(refreshing, /기기 상세를 새로고침하는 중입니다/);
  assert.ok(!refreshing.includes(evidenceMarker));
  assert.ok(!render(device).includes(evidenceMarker));
});

test("preserves historical feature labels and gives checks based on reported status", () => {
  const statuses = ["not-included", "policy-blocked", "permission-required", "not-applicable", "available"] as const;
  const html = render({
    ...device,
    reportState: "delayed",
    capabilities: statuses.map(reportedStatus => ({
      id: reportedStatus,
      label: reportedStatus,
      reportedStatus,
      available: { kind: "observed", value: reportedStatus === "available", observedAt: receivedAt },
    })),
  });
  assert.match(html, /이전 보고의 기능 상태/);
  assert.match(html, /빌드 미포함<small[^>]*>설치본의 빌드 프로필/);
  assert.match(html, /정책 차단<small[^>]*>기기에서 현재 정책 설정/);
  assert.match(html, /현장 권한 필요<small[^>]*>기기에서 기능에 필요한 권한/);
  assert.match(html, /해당 없음<small[^>]*>기기의 운영체제와 기능 지원 조건/);
  assert.doesNotMatch(html, /사용 가능으로 보고됨<small class="mgmt-detail__feature-check"/);
  assert.ok(!html.includes(evidenceMarker));
});
