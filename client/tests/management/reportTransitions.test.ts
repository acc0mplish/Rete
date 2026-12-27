import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, RecentReport } from "../../src/components/management/contracts.ts";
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

const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-124",
  name: "업무용 기기",
  alias: null,
  site: { id: "site-1", label: "서울 사업장" },
  group: null,
  owner: null,
  os: "windows",
  version: "current-device-version",
  lastReportAt: null,
  reportState: "never-reported",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
};

function report(sequence: number, version = "1.0.0", os: RecentReport["os"] = "windows"): RecentReport {
  return { sequence, receivedAt: new Date(Date.UTC(2026, 11, 27, 0, sequence)).toISOString(), os, version };
}

function render(recentReports?: readonly RecentReport[]) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", data: { ...device, recentReports }, refreshing: false },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

function transitions(html: string) {
  const match = html.match(/data-testid="report-transitions" aria-labelledby="([^"]+)">(.*?)<\/section>/s);
  assert.ok(match);
  assert.ok(match[2].includes(`<h4 id="${match[1]}">최근 보고의 운영체제·버전 변경</h4>`));
  return match[2];
}

test("counts OS-only and version-only changes and shows the newest change in time order", () => {
  const longVersion = "v-" + "x".repeat(120) + "<img>";
  const reports = [report(9, longVersion, "linux"), report(7, longVersion, "linux"),
    report(6, "1.0.0", "linux"), report(5)];
  const html = render(reports);
  const summary = transitions(html);
  assert.match(summary, /비교 가능 3쌍 · 변경 2쌍/);
  assert.match(summary, /Linux → Linux/);
  assert.ok(summary.includes(`1.0.0 → ${longVersion.replace("<img>", "&lt;img&gt;")}`));
  assert.doesNotMatch(summary, /<img\b|current-device-version/);
  assert.match(summary, /datetime="2026-12-27T00:07:00\.000Z"/i);
  assert.equal(html.match(/data-testid="report-entry"/g)?.length, 3);
  assert.match(html, /data-testid="toggle-reports" aria-expanded="false"/);
});

test("distinguishes absent history, insufficient reports, invalid pairs, and unchanged pairs", () => {
  assert.doesNotMatch(render(), /data-testid="report-transitions"/);
  for (const reports of [[], [report(1)]]) {
    const summary = transitions(render(reports));
    assert.match(summary, /비교 가능 0쌍 · 변경 0쌍.*수락된 보고가 2건 미만입니다/);
  }
  for (const invalid of [
    { ...report(2), receivedAt: "invalid" },
    { ...report(2), receivedAt: "2026-12-26T00:00:00Z" },
    { ...report(2), sequence: 1 },
    { ...report(2), sequence: 1.5 },
  ]) {
    assert.match(transitions(render([invalid, report(1)])),
      /비교 가능 0쌍 · 변경 0쌍.*비교 가능한 보고 쌍이 없습니다/);
  }
  assert.match(transitions(render([report(2), report(1)])),
    /비교 가능 1쌍 · 변경 0쌍.*운영체제·버전 변경이 없습니다/);
});

test("shows both sides of an OS-only change when reports share a receipt time", () => {
  const before = report(1);
  const after = { ...report(3, before.version, "macos"), receivedAt: before.receivedAt };
  const summary = transitions(render([after, before]));
  assert.match(summary, /비교 가능 1쌍 · 변경 1쌍/);
  assert.match(summary, /Windows → macOS/);
  assert.match(summary, /1\.0\.0 → 1\.0\.0/);
});

test("keeps invalid reports between their neighbors and limits comparison to the latest 20 reports", () => {
  const invalid = { ...report(3), receivedAt: "invalid" };
  const summary = transitions(render([report(4, "2.0.0"), invalid, report(2, "3.0.0"), report(1)]));
  assert.match(summary, /비교 가능 1쌍 · 변경 1쌍/);
  assert.match(summary, /1\.0\.0 → 3\.0\.0/);

  const latest = Array.from({ length: 20 }, (_, index) => report(21 - index));
  const capped = transitions(render([...latest, report(1, "outside-window")]));
  assert.match(capped, /비교 가능 19쌍 · 변경 0쌍/);
  assert.doesNotMatch(capped, /outside-window/);
});
