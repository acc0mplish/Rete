import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceRecord, EnrollmentEvent, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as Detail } from "../../src/components/management/DeviceDetail.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof Detail;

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

after(async () => { await vite?.close(); });

const recordedAt = "2026-12-28T03:00:00.000Z";
const firstAt = "2026-12-28T04:00:00.000Z";
const lastAt = "2026-12-28T05:00:00.000Z";
const asOf = "2026-12-28T06:00:00.000Z";
const event: EnrollmentEvent = { kind: "replaced", generation: 2, siteId: "site-1", recordedAt };
const enrollment = { generation: 2, events: [event] };
const firstReceipt = { generation: 2, sequence: 3, receivedAt: firstAt };
const latest: RecentReport = { sequence: 7, receivedAt: lastAt, os: "windows", version: "1.2.3" };
const middleReport: RecentReport = { ...latest, sequence: 5 };
const firstReport: RecentReport = { ...latest, sequence: firstReceipt.sequence, receivedAt: firstAt };
const certificate = { receivedAt: lastAt, expiresAt: firstAt, asOf };
const uncollected = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "synthetic-installation", name: "업무용 기기", alias: null,
  site: { id: event.siteId, label: "서울 사업장" }, group: null, owner: null,
  os: latest.os, version: latest.version, lastReportAt: lastAt, reportState: "normal",
  collectionOutage: null, profile: uncollected, capabilities: [], lastError: uncollected,
  history: uncollected, enrollment, firstReceipt, recentReports: [latest], reportCertificate: certificate,
};
const waiting: DeviceRecord = {
  ...device, lastReportAt: null, reportState: "never-reported",
  firstReceipt: null, reportCertificate: null, recentReports: [],
};

const unrequested: Partial<DeviceRecord>[] = [
  { enrollment: undefined }, { firstReceipt: undefined }, { reportCertificate: undefined },
];

test("classifies unrequested, waiting, missing, and aligned evidence", async () => {
  const { registrationEvidence } = await import("../../src/components/management/registrationEvidence.ts");
  for (const fields of unrequested) assert.equal(registrationEvidence({ ...device, ...fields }), null);
  assert.equal(registrationEvidence(waiting), "waiting");
  for (const fields of [{ firstReceipt: null }, { reportCertificate: null }]) {
    assert.equal(registrationEvidence({ ...device, ...fields }), "missing");
  }
  assert.equal(registrationEvidence(device), "aligned", "expiry is independent");
  assert.equal(registrationEvidence({
    ...device,
    enrollment: { ...enrollment, events: [{ ...event, kind: "moved", recordedAt: lastAt }] },
    firstReceipt: { generation: 2, sequence: latest.sequence, receivedAt: lastAt },
    reportCertificate: { ...certificate, asOf: lastAt },
  }), "aligned", "equal sequence and equal timestamps at every boundary");
});

test("rejects inconsistent registration and report evidence", async () => {
  const { registrationEvidence } = await import("../../src/components/management/registrationEvidence.ts");
  const withEvent = (fields: Partial<EnrollmentEvent>) => ({
    enrollment: { ...enrollment, events: [{ ...event, ...fields }, event] },
  });
  const cases: [string, Partial<DeviceRecord>][] = [
    ["empty history", { enrollment: { ...enrollment, events: [] } }],
    ["baseline before matching event", withEvent({ kind: "baseline" })],
    ["retired before matching event", withEvent({ kind: "retired" })],
    ["different event generation", withEvent({ generation: 1 })],
    ["different site", withEvent({ siteId: "site-2" })],
    ["different first receipt generation", { firstReceipt: { ...firstReceipt, generation: 1 } }],
    ["change after first receipt", withEvent({ recordedAt: lastAt })],
    ["first receipt after last report", { firstReceipt: { ...firstReceipt, receivedAt: asOf } }],
    ["last report after certificate snapshot", { reportCertificate: { ...certificate, asOf: firstAt } }],
    ["invalid change timestamp", withEvent({ recordedAt: "2026-02-30T03:00:00.000Z" })],
    ["non-UTC first receipt", { firstReceipt: { ...firstReceipt, receivedAt: "2026-12-28T13:00:00.000+09:00" } }],
    ["invalid snapshot timestamp", { reportCertificate: { ...certificate, asOf: "invalid" } }],
    ["equal malformed report timestamps", {
      lastReportAt: "invalid", reportCertificate: { ...certificate, receivedAt: "invalid" },
      recentReports: [{ ...latest, receivedAt: "invalid" }],
    }],
    ["first sequence exceeds latest", { firstReceipt: { ...firstReceipt, sequence: latest.sequence + 1 } }],
    ["same sequence with different times", { firstReceipt: { ...firstReceipt, sequence: latest.sequence } }],
    ["missing latest report", { recentReports: [] }],
    ["only older report matches certificate", { recentReports: [{ ...latest, receivedAt: asOf }, latest] }],
    ["certificate time differs", { reportCertificate: { ...certificate, receivedAt: firstAt } }],
    ["last report time differs", { lastReportAt: firstAt }],
    ["no last report with receipt evidence", { lastReportAt: null }],
  ];
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    cases.push(
      [`invalid matching generations ${value}`, {
        enrollment: { generation: value, events: [{ ...event, generation: value }] },
        firstReceipt: { ...firstReceipt, generation: value },
      }],
      [`invalid first sequence ${value}`, { firstReceipt: { ...firstReceipt, sequence: value } }],
      [`invalid latest sequence ${value}`, { recentReports: [{ ...latest, sequence: value }] }],
    );
  }
  for (const [label, fields] of cases) {
    assert.equal(registrationEvidence({ ...device, ...fields }), "mismatch", label);
  }
  assert.equal(registrationEvidence({ ...waiting, recentReports: [latest] }), "mismatch");
});

test("rejects contradictions below an otherwise aligned latest report", async () => {
  const { registrationEvidence } = await import("../../src/components/management/registrationEvidence.ts");
  const cases: [string, RecentReport[]][] = [
    ["first sequence has a different receipt time", [{ ...firstReport, receivedAt: lastAt }]],
    ["sequence predates the first receipt", [{ ...firstReport, sequence: 2 }]],
    ["duplicates the latest sequence", [latest]],
    ["duplicates a non-head sequence", [middleReport, middleReport]],
    ["non-head sequences ascend", [firstReport, middleReport]],
    ["received before the first receipt", [{ ...middleReport, receivedAt: recordedAt }]],
    ["received after the latest report", [{ ...middleReport, receivedAt: asOf }]],
    ["malformed timestamp", [{ ...middleReport, receivedAt: "invalid" }]],
    ["invalid clock time", [{ ...middleReport, receivedAt: "2026-12-28T04:60:00.000Z" }]],
    ["non-UTC timestamp", [{ ...middleReport, receivedAt: "2026-12-28T04:30:00.000+00:00" }]],
  ];
  for (const sequence of [0, -1, 4.5, Number.MAX_SAFE_INTEGER + 1]) {
    cases.push([`invalid non-head sequence ${sequence}`, [{ ...middleReport, sequence }]]);
  }
  for (const [label, tail] of cases) {
    assert.equal(registrationEvidence({ ...device, recentReports: [latest, ...tail] }), "mismatch", label);
  }
});

test("accepts gaps, equal receipt timestamps, and a partial recent history", async () => {
  const { registrationEvidence } = await import("../../src/components/management/registrationEvidence.ts");
  assert.equal(registrationEvidence({ ...device, recentReports: [latest, middleReport, firstReport] }), "aligned");
  assert.equal(registrationEvidence({
    ...device,
    recentReports: [latest, { ...middleReport, receivedAt: firstAt }],
  }), "aligned", "matching a timestamp does not require the first sequence to be present");
});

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

const marker = /data-testid="registration-evidence"/;
const historyRangeMarker = /data-testid="registration-history-range"/;

function evidenceMarkup(data: DeviceRecord) {
  const html = render(data);
  const region = html.match(/<([\w-]+)\b[^>]*data-testid="registration-evidence"[^>]*>(.*?)<\/\1>/s);
  assert.ok(region, "기기 상세에 등록 변경 대조가 있어야 합니다.");
  return region[2];
}

test("DeviceDetail hides registration evidence while refreshing or when any evidence was unrequested", () => {
  assert.doesNotMatch(render(device, true), marker);
  for (const fields of unrequested) assert.doesNotMatch(render({ ...device, ...fields }), marker);
});

test("DeviceDetail describes aligned evidence and distinguishes an unreported device", () => {
  const aligned = evidenceMarkup(device);
  assert.match(aligned, /변경 후 보고 대조/);
  assert.match(aligned, /수신 기록 일치/);
  assert.match(aligned, /세대 교체/);
  const details = aligned.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(details, /(?:세대\s*[:#]?\s*2\b|\b2\s*세대)/);
  assert.match(details, /\b3\b.*\b7\b/);
  assert.match(evidenceMarkup(waiting), /첫 보고 대기/);
});

test("DeviceDetail counts recent reports and indicates whether the first sequence is included", () => {
  const full = evidenceMarkup({ ...device, recentReports: [latest, middleReport, firstReport] });
  assert.match(full, historyRangeMarker);
  assert.match(full, /최근 보고 3건/);
  assert.match(full, /첫 수신 기록 포함/);
  assert.doesNotMatch(full, /첫 수신 순번 없음/);

  const partial = evidenceMarkup({
    ...device,
    recentReports: [latest, { ...middleReport, receivedAt: firstAt }],
  });
  assert.match(partial, historyRangeMarker);
  assert.match(partial, /최근 보고 2건/);
  assert.match(partial, /첫 수신 순번 없음/);
  assert.doesNotMatch(partial, /첫 수신 기록 포함|유실|복구/);
});

test("DeviceDetail hides the recent report range without aligned evidence or while refreshing", () => {
  const inconsistent = { ...device, recentReports: [latest, { ...firstReport, receivedAt: lastAt }] };
  const mismatch = evidenceMarkup(inconsistent);
  assert.match(mismatch, /대조 불가/);
  assert.doesNotMatch(mismatch, historyRangeMarker);
  assert.doesNotMatch(evidenceMarkup({ ...device, firstReceipt: null }), historyRangeMarker);
  assert.doesNotMatch(evidenceMarkup(waiting), historyRangeMarker);
  for (const fields of unrequested) {
    assert.doesNotMatch(render({ ...device, ...fields }), historyRangeMarker);
  }
  assert.doesNotMatch(render({ ...device, recentReports: [latest, firstReport] }, true), historyRangeMarker);
});
