import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceRow } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/SelectedVersions.tsx";

let vite: ViteDevServer | undefined;
let view: typeof View;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/SelectedVersions.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

const base: DeviceRow = {
  id: "device",
  name: "기기",
  alias: null,
  owner: null,
  site: { id: "site", label: "본점" },
  group: null,
  os: "windows",
  version: "1.0.0",
  lastReportAt: null,
  reportState: "never-reported",
};
const rows: readonly DeviceRow[] = [
  { ...base, id: "met", versionTarget: { target: "2.0.0", state: "met" }, reportSuspended: true },
  { ...base, id: "below", versionTarget: { target: "2.0.0", state: "below" } },
  { ...base, id: "unreported", versionTarget: { target: "2.0.0", state: "unknown" } },
  { ...base, id: "unconfigured", os: "linux", versionTarget: { target: null, state: "unconfigured" } },
  { ...base, id: "unverified", os: "linux" },
];

function render(selection: readonly DeviceRow[], configured = true) {
  return renderToStaticMarkup(createElement(view.SelectedVersions, { rows: selection, configured }));
}

test("requires both a selection and version target configuration", () => {
  assert.equal(render([]), "");
  assert.equal(render(rows, false), "");
  assert.match(render(rows.slice(-1)), /<dt>미확인<\/dt><dd>1대<\/dd>/);
});

test("counts selection snapshots by OS and reports suspended devices separately", () => {
  const html = render(rows);
  assert.match(html, /<details [^>]*data-testid="selected-versions"/);
  assert.match(html, /전체 5대/);
  assert.match(html, /보고 정지 1대/);
  assert.match(html, /업데이트 성공 여부와 설치 후 재보고는 확인되지 않습니다/);
  assert.match(html, /기기를 다시 선택해 주세요/);
  const osRows = html.split('data-testid="selected-version-os">').slice(1);
  assert.equal(osRows.length, 2);
  assert.match(osRows[0], /Windows/);
  assert.match(osRows[0], /<dt>목표 충족<\/dt><dd>1대<\/dd><dt>목표 미달<\/dt><dd>1대<\/dd><dt>미보고<\/dt><dd>1대<\/dd>/);
  assert.match(osRows[1], /Linux/);
  assert.match(osRows[1], /<dt>목표 미설정<\/dt><dd>1대<\/dd><dt>미확인<\/dt><dd>1대<\/dd>/);
  assert.doesNotMatch(html, /<(button|input|select|form)\b/i);
});
