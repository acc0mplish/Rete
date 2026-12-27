import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type {
  ClientPage, DeviceDetailProps, DeviceRecord, ManagementHomeProps, PolicyReport,
} from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  configFile: false,
  plugins: [react()],
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());

const { DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx") as
  typeof import("../../src/components/management/DeviceDetail.tsx");
const { ManagementHome } = await vite.ssrLoadModule("/src/components/management/ManagementHome.tsx") as
  typeof import("../../src/components/management/ManagementHome.tsx");

const receivedAt = "2026-12-27T00:00:00Z";
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const policyReport: PolicyReport = "terminal:unknown";
const device: DeviceRecord = {
  id: "device-1",
  name: "업무용 기기",
  alias: null,
  site: { id: "site-1", label: "서울 사업장" },
  group: null,
  owner: null,
  os: "windows",
  version: "1.0.0",
  lastReportAt: receivedAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  lastError: missing,
  history: missing,
  capabilities: [],
  policyEvidence: {
    terminal: { local: "allow", effective: "deny", version: 1, receivedAt },
    "clipboard.text-image": null,
  },
};
const page: ClientPage = {
  asOf: receivedAt,
  scopeRevision: "revision-1",
  collection: [],
  policyReport,
  counts: { normal: 0, delayed: 1, "long-unreported": 0, "never-reported": 0, pending: 0 },
  items: [{ ...device, policyReport, reportState: "delayed" }],
  planned: 0,
  total: 1,
  nextCursor: null,
};

const noop = () => {};
const ready = { kind: "ready", data: page, refreshing: false } as const;
const forbidden = { kind: "error", error: { status: 403, code: "forbidden" } } as const;

function renderList(state: ManagementHomeProps["page"] = ready, policyAvailable = true,
  feature: ManagementHomeProps["filters"]["feature"] = null) {
  return renderToStaticMarkup(createElement(ManagementHome, {
    filters: {
      q: "", site: null, group: null, os: null, status: null, policyReport, feature,
      sort: { by: "lastReportAt", direction: "desc" },
    },
    scope: { sites: [device.site], groups: [], os: [{ id: "windows", label: "Windows" }] },
    page: state,
    policyAvailable,
    pagination: { number: 1, hasPrevious: false, onPrevious: noop, onNext: noop },
    selection: { ids: [device.id], onToggle: noop, onTogglePage: noop },
    activeDeviceId: device.id,
    onFiltersChange: noop,
    onResetFilters: noop,
    onOpenDevice: noop,
    onRetry: noop,
    onRegisterHeading: noop,
    onRegisterRow: noop,
  }));
}

function renderDetail(detail: DeviceDetailProps["detail"]) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id, detail, layout: "panel", onClose: noop, onRetry: noop, onRegisterHeading: noop,
  }));
}

test("list keeps selection and detail controls and shows policy separately from the priority check", () => {
  const html = renderList();
  assert.match(html, /<input[^>]*aria-label="업무용 기기 \(device-1\) 선택"[^>]*checked/);
  assert.match(html, /data-testid="open-device"[^>]*aria-current="true"/);
  assert.match(html, /data-testid="device-next-step">보고 지연 확인<\/span>/);
  assert.match(html, /data-testid="device-policy-report">터미널 · 미확인<\/span>/);
});

test("list uses only the active selected feature and keeps report, feature and policy priority", () => {
  const featureReport = { id: "terminal", status: "permission-required" } as const;
  const row = { ...device, policyReport, featureReport };
  const disabled = { ...page, items: [row] };
  const enabled = { ...disabled, featureFilters: true } as const;
  for (const html of [
    renderList({ ...ready, data: enabled }),
    renderList({ ...ready, data: disabled }, true, "terminal"),
    renderList({ ...ready, data: enabled }, true, "clipboard.text-image"),
  ]) {
    assert.match(html, /data-testid="device-next-step">정책 보고 확인<\/span>/);
    assert.doesNotMatch(html, /data-testid="feature-report"/);
  }
  const selected = renderList({ ...ready, data: enabled }, true, "terminal");
  assert.match(selected, /data-testid="device-next-step">현장 권한 확인<\/span>/);
  assert.match(selected, /data-testid="device-policy-report">터미널 · 미확인<\/span>/);
  const delayed = renderList({
    ...ready, data: { ...enabled, items: [{ ...row, reportState: "delayed" }] },
  }, true, "terminal");
  assert.match(delayed, /data-testid="device-next-step">보고 지연 확인<\/span>/);
});

test("list drops stale guidance and hides policy on access loss", () => {
  for (const html of [renderList({ ...ready, refreshing: true }), renderList(forbidden)]) {
    assert.doesNotMatch(html, /data-testid="device-(next-step|policy-report)"/);
  }
  const normalPage = { ...page, items: [{ ...device, policyReport }] };
  const revoked = renderList({ ...ready, data: normalPage }, false);
  assert.match(revoked, /data-testid="device-next-step">최근 보고 확인<\/span>/);
  assert.doesNotMatch(revoked, /data-testid="device-policy-report"/);
});

test("detail uses fresh evidence and exposes a native button for the focusable heading", () => {
  const html = renderDetail({ kind: "ready", data: device, refreshing: false });
  assert.match(html, /data-testid="detail-next-step"><strong>정책 거부 보고 확인<\/strong><p>터미널 · 유효 설정이 거부로 보고됐습니다\.<\/p>/);
  assert.match(html, /<button type="button" class="mgmt-detail__next-step-button">정책 보고 근거 보기<\/button>/);
  assert.match(html, /<h3[^>]*tabindex="-1">정책 보고 근거<\/h3>/);
  assert.match(html, /마지막 오류<\/h3>미수집/);
});

test("detail hides guidance while refreshing or forbidden and omits absent policy targets", () => {
  for (const html of [renderDetail({ kind: "ready", data: device, refreshing: true }), renderDetail(forbidden)]) {
    assert.doesNotMatch(html, /data-testid="(detail-next-step|policy-evidence)"|mgmt-detail__next-step-button/);
  }
  const html = renderDetail({
    kind: "ready", data: { ...device, policyEvidence: undefined, policyReport }, refreshing: false,
  });
  assert.match(html, /data-testid="detail-next-step"><strong>최근 보고 확인<\/strong>/);
  assert.match(html, /설치 및 보고 보기<\/button>/);
  assert.doesNotMatch(html, /정책 보고 근거 보기|data-testid="policy-evidence"/);
});
