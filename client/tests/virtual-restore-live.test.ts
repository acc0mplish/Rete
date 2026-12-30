import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionEvent } from "../src/lib/api.ts";
import type * as View from "../src/components/VirtualDisplayPanel.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import type * as Session from "../src/lib/session.ts";
import { currentVirtualRestoreReason, type VirtualRestoreReason } from "../src/lib/virtual-restore.ts";
import { createTestServer } from "./vite-test-cache.ts";

const pending = "local display recovery still pending";
const displayLost = "virtual display lost during privacy mode";
const driverMissing = "virtual display driver unavailable during privacy mode";
const notice = /role="status" data-testid="virtual-restore-reason"/;
const routes = "virtual:rete-module-routes";
let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let i18n: typeof I18n;
let sessionModule: typeof Session;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react(), {
      name: "virtual-restore-live-ssr",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === routes) return "\0" + routes;
        if (importer?.endsWith("/src/lib/api.ts") && /^\.\/backend\/(tauri|web)$/.test(id)) {
          return "\0virtual-restore-backend";
        }
        if (id === "./audio-worklet?worker&url") return "\0virtual-restore-worklet";
      },
      load(id) {
        if (id === "\0" + routes) return `
          export const ACTIVE_MODULE_ROUTES = [];
          export const BUILD_PROFILE = "full";
          export const EXCLUDED_MODULE_IDS = [];
        `;
        if (id === "\0virtual-restore-backend") return `
          export const tauriBackend = () => ({ kind: "desktop", frame: null });
          export const webBackend = tauriBackend;
        `;
        if (id === "\0virtual-restore-worklet") return 'export default "/unused-worklet.js";';
      },
      transform(code, id, options) {
        if (options?.ssr && id.endsWith("/src/lib/i18n.ts")) {
          return code.replaceAll("useSyncExternalStore(subscribe, getLang)", "useSyncExternalStore(subscribe, getLang, getLang)");
        }
      },
    }],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/VirtualDisplayPanel.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
  sessionModule = await vite.ssrLoadModule("/src/lib/session.ts") as typeof Session;
});

after(async () => { await vite?.close(); });

function fixture(sid = 7) {
  // Keep the real event handler and notification path without constructing DOM/input surfaces.
  const s: Session.RemoteSession = Object.assign(Object.create(sessionModule.RemoteSession.prototype), {
    sid, state: "live", mode: "desktop", hostPlatform: "windows",
    privacyState: null, privacyDetail: null, privacyWanted: false, annotating: false,
    virtualDisplay: null, virtualLayout: null, virtualLayoutConflict: false,
    version: 0, listeners: new Set(), popouts: new Map(),
    link: { command: () => assert.fail("Unexpected session command") },
  });
  const events = s as unknown as { onEvent(event: SessionEvent): void };
  return {
    s,
    report(state: NonNullable<Session.RemoteSession["privacyState"]>, detail: string | null) {
      events.onEvent({ type: "privacy", state, detail });
    },
    render(restoreReason?: VirtualRestoreReason) {
      return renderToStaticMarkup(createElement(view.VirtualDisplayPanel, { s, restoreReason }));
    },
  };
}

test("only exact failed or unavailable Windows desktop privacy reports produce restore reasons", () => {
  const { s, report } = fixture();
  for (const state of ["failed", "unavailable"] as const) {
    report(state, pending);
    assert.equal(currentVirtualRestoreReason(s), "pending");
    report(state, displayLost);
    assert.equal(currentVirtualRestoreReason(s), "displayLost");
    report(state, driverMissing);
    assert.equal(currentVirtualRestoreReason(s), "driverMissing");
    for (const detail of [null, "input-protection-required", `${pending} `, `prefix: ${displayLost}`, `${driverMissing} `]) {
      report(state, detail);
      assert.equal(currentVirtualRestoreReason(s), undefined);
    }
  }
  for (const state of ["off", "on", "starting", "screenOnly", "notAllowed"] as const) {
    report(state, pending);
    assert.equal(currentVirtualRestoreReason(s), undefined);
  }
});

test("privacy recovery notice requires a live Windows desktop with a session ID", () => {
  const { s, report } = fixture(0);
  report("failed", pending);
  assert.equal(currentVirtualRestoreReason(s), "pending");
  for (const change of [
    { sid: null }, { state: "reconnecting" }, { state: "closed" },
    { mode: "viewOnly" }, { mode: "extension" }, { hostPlatform: "mac" }, { hostPlatform: null },
  ] as const) {
    assert.equal(currentVirtualRestoreReason({ ...s, ...change }), undefined);
  }
  assert.equal(currentVirtualRestoreReason(fixture(8).s), undefined);
});

test("panel shows the latest translated privacy restore reason and preserves explicit overrides", () => {
  const { s, report, render } = fixture();
  for (const lang of ["en", "ko"] as const) {
    i18n.setLang(lang);
    report("failed", pending);
    const pendingMarkup = render();
    assert.match(pendingMarkup, notice);
    assert.match(pendingMarkup, lang === "en" ? /Local display recovery is still pending/ : /로컬 디스플레이 복구가 아직 완료되지 않았습니다/);
    assert.doesNotMatch(pendingMarkup, /driver|layout was kept|드라이버|화면 배치를 유지/);
    assert.match(render("activeSession"), lang === "en" ? /Another session is active/ : /다른 세션이 활성 상태/);
    report("unavailable", displayLost);
    const lostMarkup = render();
    assert.match(lostMarkup, notice);
    assert.match(lostMarkup, lang === "en" ? /virtual display was lost/ : /가상 디스플레이 연결이 끊어졌습니다/);
    assert.doesNotMatch(lostMarkup, /driver|드라이버|pending|복구가 아직/i);
    report("unavailable", driverMissing);
    assert.match(render(), lang === "en" ? /driver is unavailable/ : /드라이버를 사용할 수 없어/);
    report("off", null);
    assert.doesNotMatch(render(), notice);
    assert.match(render("driverMissing"), notice);
  }
  assert.equal(s.version, 8);
  assert.doesNotMatch(fixture(8).render(), notice);
});
