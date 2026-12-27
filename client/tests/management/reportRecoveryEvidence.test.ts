import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import { REPORT_STATES } from "../../src/components/management/contracts.ts";
import type { DeviceRecord, ReportRecovery } from "../../src/components/management/contracts.ts";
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

const previousAt = "2026-12-27T00:00:00.000Z";
const firstAt = "2026-12-27T00:03:00.001Z";
const confirmedAt = "2026-12-27T00:06:00.001Z";
const observing: ReportRecovery = { phase: "observing", previousAt, firstAt, confirmedAt: null };
const confirmed: ReportRecovery = { ...observing, phase: "confirmed", confirmedAt };
const site = { id: "site-1", label: "서울 사업장" };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-1",
  name: "업무용 기기",
  alias: null,
  site,
  group: null,
  owner: null,
  os: "windows",
  version: "0.5.7",
  lastReportAt: firstAt,
  reportState: "normal",
  reportControl: { id: "installation-1", generation: 1, suspended: false, revision: "revision-1", events: [] },
  reportRecovery: observing,
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
};

function render(data: DeviceRecord) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing: false },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

function evidence(data: DeviceRecord) {
  const html = render(data);
  assert.match(html, /마지막 성공 보고.*data-testid="report-recovery"/);
  const section = html.match(/<section[^>]*data-testid="report-recovery"[^>]*>.*?<\/section>/)?.[0];
  assert.ok(section);
  const heading = section.match(/<h4 id="([^"]+)">/)?.[1];
  assert.ok(heading);
  assert.ok(section.includes(`aria-labelledby="${heading}"`));
  assert.match(section, /180초.*장애 원인 해소와 장애 종료 여부는 확인되지 않았습니다/);
  return section;
}

test("shows the first accepted report after a delay with both receipt times", () => {
  const section = evidence(device);
  assert.match(section, /보고 지연 후 첫 수신/);
  assert.doesNotMatch(section, /연속 2회 수신<\/h4>|두 번째 수신/);
  assert.ok(section.includes(`<dt>지연 전 마지막 수신</dt><dd><time dateTime="${previousAt}"`));
  assert.ok(section.includes(`<dt>첫 수신</dt><dd><time dateTime="${firstAt}"`));
});

test("shows both consecutive receipts and retains the second receipt after newer reports", () => {
  const section = evidence({
    ...device,
    lastReportAt: "2026-12-27T00:08:00.000Z",
    reportRecovery: confirmed,
  });
  assert.match(section, /보고 지연 후 연속 2회 수신/);
  for (const receipt of [previousAt, firstAt, confirmedAt]) {
    assert.ok(section.includes(`dateTime="${receipt}"`));
  }
  assert.ok(section.includes(`<dt>두 번째 수신</dt><dd><time dateTime="${confirmedAt}"`));
  assert.doesNotMatch(section, /00:08:00/);
});

test("hides evidence without admin controls or during suspension, outage, or non-normal reports", () => {
  const { reportRecovery, ...withoutEvidence } = device;
  const { reportControl, ...withoutControls } = device;
  assert.doesNotMatch(render(withoutEvidence), /data-testid="report-recovery"/);
  assert.doesNotMatch(render(withoutControls), /data-testid="report-recovery"/);
  assert.ok(reportControl && reportRecovery);

  const hidden: DeviceRecord[] = [
    { ...device, reportSuspended: true },
    { ...device, reportControl: { ...reportControl, suspended: true } },
    { ...device, collectionOutage: { site, lastConfirmedAt: firstAt } },
    { ...device, lastReportAt: null },
  ];
  for (const reportState of REPORT_STATES) {
    if (reportState !== "normal") hidden.push({ ...device, reportState });
  }
  for (const data of hidden) assert.doesNotMatch(render(data), /data-testid="report-recovery"/);
});
