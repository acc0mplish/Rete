import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as Detail } from "../../src/components/management/DeviceDetail.tsx";
import type { ReportCertificatePanel as Panel } from "../../src/components/management/ReportCertificatePanel.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof Detail;
let ReportCertificatePanel: typeof Panel;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
  ({ ReportCertificatePanel } = await vite.ssrLoadModule("/src/components/management/ReportCertificatePanel.tsx"));
});

after(async () => {
  await vite?.close();
});

const receivedAt = "2026-12-27T00:00:00.000Z";
const otherTime = "2026-12-27T00:00:01.000Z";
const certificate = { receivedAt, expiresAt: "2027-02-01T00:00:00.000Z", asOf: otherTime };
const latest: RecentReport = { sequence: 7, receivedAt, os: "windows", version: "0.5.7" };
const binding = /<dd\b[^>]* data-testid="report-certificate-binding"[^>]*>2세대 · 순번 7<\/dd>/;
const unavailable = /<dd\b[^>]* data-testid="report-certificate-binding"[^>]*>대조 불가<\/dd>/;

type PanelProps = ComponentProps<typeof Panel>;

function renderPanel(overrides: Partial<PanelProps> = {}) {
  return renderToStaticMarkup(createElement(ReportCertificatePanel, {
    certificate, generation: 2, latest, lastReportAt: receivedAt, ...overrides,
  }));
}

test("certificate panel shows the matched binding first and keeps null uncollected", () => {
  const html = renderPanel();
  assert.match(html, /<dl>\s*<dt>등록 세대 · 보고 순번<\/dt>/);
  assert.match(html, binding);

  const uncollected = renderPanel({ certificate: null });
  assert.match(uncollected, /미수집/);
  assert.doesNotMatch(uncollected, /data-testid="report-certificate-binding"/);
});

test("certificate panel requires valid, complete and matching report evidence", () => {
  const invalidTime = "invalid timestamp";
  const cases: [string, Partial<PanelProps>][] = [
    ["all three timestamps agree but are invalid", {
      certificate: { ...certificate, receivedAt: invalidTime },
      latest: { ...latest, receivedAt: invalidTime },
      lastReportAt: invalidTime,
    }],
    ["generation missing", { generation: undefined }],
    ["latest report missing", { latest: undefined }],
    ["last report time missing", { lastReportAt: undefined }],
    ["last report time null", { lastReportAt: null }],
    ["certificate time differs", { certificate: { ...certificate, receivedAt: otherTime } }],
    ["latest report time differs", { latest: { ...latest, receivedAt: otherTime } }],
    ["last report time differs", { lastReportAt: otherTime }],
  ];
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    cases.push([`invalid generation ${value}`, { generation: value }]);
    cases.push([`invalid sequence ${value}`, { latest: { ...latest, sequence: value } }]);
  }
  for (const [label, props] of cases) {
    assert.match(renderPanel(props), unavailable, label);
  }
});

test("DeviceDetail hides certificate evidence during refresh and when unrequested", () => {
  const device: DeviceRecord = {
    id: "installation-1",
    name: "업무용 기기",
    alias: null,
    site: { id: "site-1", label: "서울 사업장" },
    group: null,
    owner: null,
    os: latest.os,
    version: latest.version,
    lastReportAt: receivedAt,
    reportState: "normal",
    collectionOutage: null,
    enrollment: { generation: 2, events: [] },
    recentReports: [latest, { ...latest, sequence: 6, receivedAt: "2026-12-26T00:00:00.000Z" }],
    profile: { kind: "observed", value: "agent", observedAt: receivedAt },
    capabilities: [],
    lastError: { kind: "observed", value: null, observedAt: receivedAt },
    history: { kind: "observed", value: [], observedAt: receivedAt },
  };
  const render = (data: DeviceRecord, refreshing: boolean) => renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", data, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));

  const selected = { ...device, reportCertificate: certificate };
  assert.match(render(selected, false), binding);
  assert.doesNotMatch(render(selected, true), /data-testid="report-certificate(?:-binding)?"/);
  assert.doesNotMatch(render(device, false), /data-testid="report-certificate(?:-binding)?"/);
});
