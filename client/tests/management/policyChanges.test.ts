import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { DeviceRecord, PolicyReport } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  configFile: false,
  plugins: [react()],
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());

const { DetailNextStep, DeviceNextStep } = await vite.ssrLoadModule("/src/components/management/DeviceGuidance.tsx") as
  typeof import("../../src/components/management/DeviceGuidance.tsx");

const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "synthetic-device", name: "합성 기기", alias: null,
  site: { id: "synthetic-site", label: "합성 사업장" }, group: null, owner: null,
  os: "windows", version: "1.0.0", lastReportAt: "2026-12-27T00:00:00Z", reportState: "normal",
  collectionOutage: null, profile: missing, lastError: missing, history: missing, capabilities: [],
};

const conditions = [
  ["lower", "버전 하락", "정책 이력 확인"],
  ["changed", "동일 버전 유효값 변경", "정책 이력 확인"],
  ["incomparable", "비교 불가", "수신 기록 확인"],
] as const;

for (const [module, moduleLabel] of [["terminal", "터미널"], ["clipboard.text-image", "클립보드"]] as const) {
  for (const [condition, conditionLabel, nextStep] of conditions) {
    test(`SSR shows ${module} ${condition} and its next step`, () => {
      const policyReport: PolicyReport = `${module}:${condition}`;
      const html = renderToStaticMarkup(createElement(DeviceNextStep, {
        row: { ...device, policyReport }, outage: null, selectedPolicy: policyReport,
      }));
      assert.match(html, new RegExp(`data-testid="device-policy-report">${moduleLabel}[^<]* · ${conditionLabel}</span>`));
      assert.match(html, new RegExp(`data-testid="device-next-step">${nextStep}</span>`));
      assert.doesNotMatch(html, /미확인/);
    });
  }
}

test("report, version and selected feature checks precede the policy comparison", () => {
  const policyReport = "terminal:lower";
  const row = { ...device, policyReport, featureReport: { id: "terminal", status: "permission-required" } } as const;
  const versionTarget = { state: "below", target: "2.0.0" } as const;
  for (const [candidate, label] of [
    [{ ...row, versionTarget, reportState: "delayed" }, "보고 지연 확인"],
    [{ ...row, versionTarget }, "목표 버전 확인"],
    [row, "현장 권한 확인"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(DeviceNextStep, {
      row: candidate, outage: null, selectedPolicy: policyReport, selectedFeature: "terminal",
    }));
    assert.match(html, new RegExp(`data-testid="device-next-step">${label}</span>`));
    assert.match(html, /data-testid="device-policy-report">터미널 · 버전 하락<\/span>/);
  }
});

test("missing or mismatched list evidence and direct detail do not imply a comparison", () => {
  const policyReport = "terminal:incomparable";
  for (const row of [device, { ...device, policyReport: "terminal:unknown" } as const]) {
    const html = renderToStaticMarkup(createElement(DeviceNextStep, { row, outage: null, selectedPolicy: policyReport }));
    assert.match(html, /data-testid="device-next-step">최근 보고 확인<\/span>/);
    assert.doesNotMatch(html, /device-policy-report/);
  }
  const html = renderToStaticMarkup(createElement(DetailNextStep, {
    device: { ...device, policyReport }, targets: { report: null, version: null, features: null, policy: null },
  }));
  assert.match(html, /<strong>최근 보고 확인<\/strong>/);
  assert.doesNotMatch(html, /비교 불가|정책 보고 근거 보기/);
});
