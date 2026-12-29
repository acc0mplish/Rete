import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceDetailProps, DeviceRecord } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as Detail } from "../../src/components/management/DeviceDetail.tsx";
import type { PreflightCompare as Compare } from "../../src/components/management/PreflightCompare.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof Detail;
let PreflightCompare: typeof Compare;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
  ({ PreflightCompare } = await vite.ssrLoadModule("/src/components/management/PreflightCompare.tsx"));
});

after(async () => {
  await vite?.close();
});

const id = "installation-1";
const site = { id: "site-1", label: "서울 사업장" };
const receivedAt = "2026-12-27T00:00:00.000Z";
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const reportControl = { id, generation: 1, revision: "a".repeat(64), suspended: false, events: [] };
const device: DeviceRecord = {
  id,
  name: "업무용 기기",
  alias: null,
  site,
  group: null,
  owner: null,
  os: "windows",
  version: "1.0.0",
  lastReportAt: receivedAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
  reportControl,
  recentReports: [{ sequence: 1, receivedAt, os: "windows", version: "1.0.0" }],
  preflight: {
    receivedAt, arch: "x64", requiredMiB: 256, space: "enough",
    install: "user", service: "not-applicable", tray: "running", session: "active",
  },
};

const noop = () => {};

function renderCompare(record: DeviceRecord, refreshing = false) {
  return renderToStaticMarkup(createElement(PreflightCompare, {
    device: record, refreshing, onRefresh: noop,
  }));
}

function renderDetail(detail: DeviceDetailProps["detail"], access: Pick<DeviceDetailProps, "canComparePreflight"> = {}) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    ...access, id, detail, layout: "panel", onClose: noop, onRetry: noop, onRegisterHeading: noop,
  }));
}

const baselineButton = /<button\b[^>]*\sdata-testid="preflight-baseline"[^>]*>/;
const unavailable = /\s(?:disabled|hidden)(?=[\s=>])/;
const comparison = /data-testid="preflight-(?:comparison|change|recheck|clear)"/;
const recoveryNotices = /data-testid="preflight-(?:recovery|reconfirm)"/;

function assertBaselineEnabled(html: string) {
  const button = html.match(baselineButton)?.[0];
  assert.ok(button, "expected a baseline button");
  assert.doesNotMatch(button, unavailable);
  assert.doesNotMatch(html, comparison);
}

function assertBaselineUnavailable(html: string) {
  const button = html.match(baselineButton)?.[0];
  if (button) {
    assert.match(button, unavailable);
  } else {
    assert.doesNotMatch(html, /data-testid="preflight-baseline"/);
  }
  assert.doesNotMatch(html, comparison);
}

test("preflight comparison enables baseline selection on a settled eligible device", () => {
  const html = renderCompare(device);
  assertBaselineEnabled(html);
  assert.doesNotMatch(html, recoveryNotices);
});

test("preflight comparison blocks initial baseline selection during refresh", () => {
  const html = renderCompare(device, true);
  assertBaselineUnavailable(html);
  assert.doesNotMatch(html, recoveryNotices);
});

const ineligible = [
  ["missing preflight", { preflight: undefined }],
  ["reporting suspended", { reportControl: { ...reportControl, suspended: true } }],
  ["collection outage", { collectionOutage: { site, lastConfirmedAt: receivedAt } }],
  ["delayed report", { reportState: "delayed" }],
] as const satisfies readonly (readonly [string, Partial<DeviceRecord>])[];

for (const [reason, overrides] of ineligible) {
  test(`preflight comparison blocks initial baseline selection for ${reason}`, () => {
    assertBaselineUnavailable(renderCompare({ ...device, ...overrides }));
  });
}

const ready = { kind: "ready", data: device, refreshing: false } as const;
const allowed = { canComparePreflight: true } as const;

test("device detail gates baseline selection on explicit permission", () => {
  for (const access of [{}, { canComparePreflight: false }]) {
    const html = renderDetail(ready, access);
    assert.match(html, /data-testid="platform-checks"/);
    assert.doesNotMatch(html, /data-testid="preflight-baseline"/);
    assert.doesNotMatch(html, comparison);
    assert.doesNotMatch(html, recoveryNotices);
  }
  assertBaselineEnabled(renderDetail(ready, allowed));
});

test("allowed device detail blocks baseline selection while refreshing or ineligible", () => {
  assertBaselineUnavailable(renderDetail({ ...ready, refreshing: true }, allowed));
  assertBaselineUnavailable(renderDetail({ ...ready, data: { ...device, preflight: undefined } }, allowed));
});
