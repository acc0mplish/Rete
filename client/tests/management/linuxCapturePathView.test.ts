import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { PlatformPreflight, RecentReport } from "../../src/components/management/contracts.ts";
import type { PlatformChecks as Checks } from "../../src/components/management/PlatformChecks.tsx";
import type { PreflightHistory as History } from "../../src/components/management/PreflightHistory.tsx";

let vite: ViteDevServer | undefined;
let PlatformChecks: typeof Checks;
let PreflightHistory: typeof History;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ PlatformChecks } = await vite.ssrLoadModule("/src/components/management/PlatformChecks.tsx"));
  ({ PreflightHistory } = await vite.ssrLoadModule("/src/components/management/PreflightHistory.tsx"));
});

after(async () => {
  await vite?.close();
});

type LinuxPreflight = Extract<PlatformPreflight, { capture: string }> & {
  readonly capturePath?: "x11" | "portal" | "wlr";
};

const legacy: LinuxPreflight = {
  receivedAt: "2026-12-29T00:00:00.000Z",
  arch: "x64",
  requiredMiB: 256,
  space: "enough",
  session: "wayland",
  capture: "available",
  input: "available",
};
const x11 = { ...legacy, session: "x11", capturePath: "x11" } as const;
const portal = { ...legacy, capturePath: "portal" } as const;
const wlr = { ...legacy, capturePath: "wlr" } as const;

function renderChecks(preflight: LinuxPreflight, historical = false) {
  return renderToStaticMarkup(createElement(PlatformChecks, {
    os: "linux", preflight, historical, receivedAt: preflight.receivedAt,
  }));
}

function capturePathText(html: string) {
  const value = html.match(/<dt\b[^>]*>화면 캡처 경로<\/dt>\s*<dd\b[^>]*>(.*?)<\/dd>/s)?.[1];
  assert.ok(value, "expected a screen capture path field");
  return value.replace(/<[^>]+>/g, "").trim();
}

function renderHistory(...preflights: (LinuxPreflight | null)[]) {
  const reports: RecentReport[] = preflights.map((_, index) => ({
    sequence: preflights.length - index,
    receivedAt: new Date(Date.parse(legacy.receivedAt) - index * 60_000).toISOString(),
    os: "linux",
    version: "1.0.0",
  }));
  const history = preflights.map((preflight, index) => ({
    sequence: reports[index].sequence,
    preflight: preflight && { ...preflight, receivedAt: reports[index].receivedAt },
  }));
  const html = renderToStaticMarkup(createElement(PreflightHistory, { history, reports }));
  const rows = html.split('data-testid="preflight-history-row"').slice(1);
  assert.equal(rows.length, preflights.length);
  return rows;
}

test("Linux detail shows the reported path and does not infer one for legacy reports", () => {
  for (const [preflight, expected] of [
    [x11, "X11"],
    [portal, "Wayland 포털"],
    [wlr, "Wayland wlroots"],
    [legacy, "미확인"],
    [{ ...legacy, session: "x11" }, "미확인"],
  ] as const) {
    assert.equal(capturePathText(renderChecks(preflight)), expected);
  }
});

test("blocked wlroots guidance differs from a portal approval wait", () => {
  const blocked = renderChecks({ ...wlr, capture: "blocked" });
  const pending = renderChecks({ ...portal, capture: "approval-required" });
  assert.equal(capturePathText(blocked), "Wayland wlroots");
  assert.equal(capturePathText(pending), "Wayland 포털");
  assert.match(blocked, /차단됨/);
  assert.doesNotMatch(blocked, /재\s*승인|승인 창|다시\s*승인/);
  assert.match(pending, /포털 승인 대기/);
  assert.match(pending, /화면 캡처[^.]*승인 창/);
  for (const html of [blocked, pending]) {
    assert.match(html, /중계 연결 장애는 별도/);
    assert.match(html, /무인 지원 가능 여부를 판단할 수 없습니다/);
  }
});

test("historical detail keeps the reported path and calls for a current on-site check", () => {
  const html = renderChecks(portal, true);
  assert.equal(capturePathText(html), "Wayland 포털");
  assert.match(html, /이전 보고의 점검 결과/);
  assert.match(html, /이전 보고[^<]*현장[^<]*다시 확인/);
});

test("recent history distinguishes recorded paths, legacy reports and uncollected checks", () => {
  const [x11Row, portalRow, wlrRow, uncollectedRow, legacyRow] = renderHistory(x11, portal, wlr, null, legacy);
  assert.equal(capturePathText(x11Row), "Wayland 포털 → X11");
  assert.equal(capturePathText(portalRow), "Wayland wlroots → Wayland 포털");
  assert.equal(capturePathText(wlrRow), "Wayland wlroots");
  assert.equal(capturePathText(legacyRow), "미확인");
  assert.match(uncollectedRow, /플랫폼 점검<\/dt><dd>미수집/);
  assert.doesNotMatch(uncollectedRow, /화면 캡처 경로/);
});

test("adjacent reports flag a path-only switch or omission as the sole check difference", () => {
  for (const [previous, current, expected] of [
    [portal, wlr, "Wayland 포털 → Wayland wlroots"],
    [wlr, legacy, "Wayland wlroots → 미확인"],
  ] as const) {
    const [latest, older] = renderHistory(current, previous);
    assert.equal(capturePathText(latest), expected);
    assert.equal((latest.match(/data-testid="preflight-history-change"/g) ?? []).length, 1);
    assert.doesNotMatch(older, /data-testid="preflight-history-change"/);
  }
});
