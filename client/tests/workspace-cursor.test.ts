import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as LiveStatus from "../src/components/management/workspace/LiveDeviceStatus.tsx";

let vite: ViteDevServer | undefined;
let status: typeof LiveStatus;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  status = await vite.ssrLoadModule(
    "/src/components/management/workspace/LiveDeviceStatus.tsx",
  ) as typeof LiveStatus;
});

after(async () => {
  await vite?.close();
});

const render = (component: unknown, props: unknown): string =>
  renderToStaticMarkup(createElement(component as never, props as never));

const counts = { normal: 21, delayed: 22, "long-unreported": 23, "never-reported": 24, pending: 25 };

test("LiveReportSummary renders validated report counts", () => {
  const markup = render(status.LiveReportSummary, {
    page: { total: 115, counts, reportCounts: counts },
  });
  assert.match(markup, /data-testid="workspace-report-counts"/);
  for (const value of Object.values(counts)) assert.ok(markup.includes(String(value)));
});

test("LiveReportSummary suppresses missing, negative, fractional, or mismatched counts", () => {
  const invalid = [
    undefined,
    null,
    { ...counts, pending: undefined },
    { ...counts, pending: -1 },
    { normal: 1.5, delayed: 1.5, "long-unreported": 0, "never-reported": 0, pending: 0 },
    counts,
  ];
  const totals = [115, 115, 90, 89, 3, 114];
  invalid.forEach((value, index) => {
    const page = { total: totals[index], counts: value, reportCounts: value };
    const markup = render(status.LiveReportSummary, { page });
    assert.equal(markup.includes("workspace-report-counts"), false, String(index));
  });
});

test("LiveDeviceStatus escapes hostile device labels", () => {
  const hostile = '<script>alert("x")</script>';
  const markup = render(status.LiveDeviceStatus, {
    row: { id: "a", version: hostile, label: "hidden-label", name: "hidden-name", reportSuspended: false, reportState: "normal" },
  });
  assert.equal(markup.includes("<script>"), false);
  assert.ok(markup.includes("&lt;script&gt;"));
  assert.ok(markup.includes('data-testid="workspace-device-status-a"'));
  assert.equal(markup.includes("hidden-label"), false);
  assert.equal(markup.includes("hidden-name"), false);
});

const visible = (markup: string): string =>
  markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const SUSPENDED = /suspend|중지|중단|정지/iu;
const NORMAL = /normal|정상/iu;

test("LiveDeviceStatus gives reportSuspended priority over reportState", () => {
  const base = { id: "a", version: "1.0", reportSuspended: true, reportState: "normal" };
  const suspended = render(status.LiveDeviceStatus, { row: base });
  const suspendedDelayed = render(status.LiveDeviceStatus, { row: { ...base, reportState: "delayed" } });
  const active = render(status.LiveDeviceStatus, { row: { ...base, reportSuspended: false } });

  assert.notEqual(suspended, active);
  assert.match(suspended, SUSPENDED);
  assert.doesNotMatch(visible(suspended), NORMAL);
  assert.equal(visible(suspendedDelayed), visible(suspended));
  assert.match(visible(active), NORMAL);
  assert.doesNotMatch(visible(active), SUSPENDED);
});
