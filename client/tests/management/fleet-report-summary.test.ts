import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ReportView from "../../src/components/management/scopedDevices/DeviceReport.tsx";

let vite: ViteDevServer | undefined;
let view: typeof ReportView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule(
    "/src/components/management/scopedDevices/DeviceReport.tsx",
  ) as typeof ReportView;
});

after(async () => {
  await vite?.close();
});

const rows = [
  { id: "device-a", name: "Alpha", report: { state: "normal" } },
  { id: "device-b", name: "Beta", report: { state: "normal" } },
  { id: "device-c", name: "Gamma", report: { state: "delayed" } },
  { id: "device-d", name: "Delta", report: { state: "unexpected" } },
  { id: "device-e", name: "Epsilon", report: null },
  { id: "device-f", name: "Zeta" },
];

test("counts only positive report states and treats missing states as unknown", () => {
  assert.deepEqual(view.summarizeReportStates(rows), [
    { state: "normal", count: 2 },
    { state: "delayed", count: 1 },
    { state: "unknown", count: 3 },
  ]);
  assert.deepEqual(view.summarizeReportStates([]), []);
});

test("renders a localized current-list summary above rows without identifiers", () => {
  const en = renderToStaticMarkup(createElement(view.DeviceReportSummary, {
    rows, language: "en",
  }));
  assert.match(en, /Current list only, not the whole fleet/);
  assert.match(en, /Report current at check/);
  assert.match(en, /2 devices/);
  assert.match(en, /Report delayed/);
  assert.match(en, /Report status unknown/);
  assert.match(en, /3 devices/);
  assert.doesNotMatch(en, /Report long overdue|No report|Reporting paused/);
  for (const identifier of ["device-", "Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]) {
    assert.ok(!en.includes(identifier), identifier);
  }

  const ko = renderToStaticMarkup(createElement(view.DeviceReportSummary, {
    rows, language: "ko",
  }));
  assert.match(ko, /현재 목록만 집계\(전체 기기 아님\)/);
  assert.match(ko, /기기 2대/);
  assert.match(ko, /보고 상태 알 수 없음/);

  assert.equal(renderToStaticMarkup(createElement(view.DeviceReportSummary, {
    rows: [], language: "en",
  })), "");
});
