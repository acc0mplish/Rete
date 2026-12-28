import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord } from "../../src/components/management/contracts.ts";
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
const firstReceipt = { generation: 3, sequence: 47, receivedAt: "2026-12-28T03:34:56.000Z" };
const lastReportAt = "2026-12-28T04:00:00.000Z";
const device: DeviceRecord = {
  id: "synthetic-installation", name: "업무용 기기", alias: null,
  site: { id: "site-1", label: "서울 사업장" }, group: null, owner: null,
  os: "windows", version: "1.2.3", lastReportAt, reportState: "normal",
  collectionOutage: null, profile: missing, capabilities: [], lastError: missing, history: missing,
  enrollment: { generation: firstReceipt.generation, events: [] },
  recentReports: Array.from({ length: 20 }, (_, index) => ({
    sequence: 70 - index, receivedAt: lastReportAt, os: "windows", version: "1.2.3",
  })),
};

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

const marker = /data-testid="first-receipt"/;

function receiptText(data: DeviceRecord) {
  const html = render(data);
  const receipt = html.match(/<([\w-]+)\b[^>]*data-testid="first-receipt"[^>]*>(.*?)<\/\1>/s);
  assert.ok(receipt, "기기 상세에 첫 수신 근거가 있어야 합니다.");
  return receipt[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("device detail shows the current generation and retained first receipt in KST", () => {
  const data = { ...device, firstReceipt };
  const text = receiptText(data);
  assert.match(text, /(?:세대\s*[:#]?\s*3\b|\b3\s*세대)/);
  assert.match(text, /(?:순번\s*[:#]?\s*47\b|\b47\s*번)/);
  assert.match(text, /(?:12:34:56|12\s*시\s*34\s*분\s*56\s*초)/);
  assert.ok(render(data).includes(`dateTime="${firstReceipt.receivedAt}"`));
  assert.match(text, /배포.*원격\s*권한.*입증하지 않습니다/);
});

test("device detail distinguishes waiting from an already reported device without receipt evidence", () => {
  const waiting = receiptText({
    ...device, firstReceipt: null, lastReportAt: null, recentReports: [], reportState: "never-reported",
  });
  assert.match(waiting, /첫 보고 대기/);
  assert.doesNotMatch(waiting, /첫 수신 근거 없음/);
  const reported = receiptText({ ...device, firstReceipt: null });
  assert.match(reported, /첫 수신 근거 없음/);
  assert.doesNotMatch(reported, /첫 보고 대기/);
});

test("device detail hides first receipt during refresh and without enrollment or a supplied value", () => {
  assert.doesNotMatch(render(device), marker);
  for (const value of [firstReceipt, null]) {
    assert.doesNotMatch(render({ ...device, enrollment: undefined, firstReceipt: value }), marker);
    assert.doesNotMatch(render({ ...device, firstReceipt: value }, true), marker);
  }
});
