import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Plugin } from "vite";
import type { MsgKey } from "../src/lib/i18n.ts";
import type { RemoteSession } from "../src/lib/session.ts";
import { MODULE_ROUTE_CATALOG } from "../src/modules/route-catalog.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const excludedModules = [
  "media.mic", "media.camera", "app.remote", "display.privacy",
  "media.audio", "session.host-mute", "clipboard.text-image",
];
const routesId = "virtual:rete-module-routes";
const hooksId = "virtual:toolbar-session-react";

function fixtures(excluded: readonly string[]): Plugin {
  const routes = MODULE_ROUTE_CATALOG.filter(({ module }) => !excluded.includes(module));
  return {
    name: "fixture-toolbar-session",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === routesId || source === hooksId) return "\0" + source;
      if (importer?.endsWith("/src/lib/api.ts") && /^\.\/backend\/(tauri|web)$/.test(source)) {
        return "\0toolbar-session-backend";
      }
      if (importer?.includes("/src/") && /\/platform(?:\.ts)?$/.test(source)) {
        return "\0toolbar-session-platform";
      }
      return null;
    },
    transform(code, id) {
      if (!id.startsWith(root + "src/") || !code.includes("useSyncExternalStore")) return null;
      return code.replace(/from ["']react["']/g, `from "${hooksId}"`);
    },
    load(id) {
      if (id === "\0" + routesId) return `
        export const BUILD_PROFILE = "full";
        export const EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)};
        export const ACTIVE_MODULE_ROUTES = ${JSON.stringify(routes)}.map(route => ({
          ...route,
          load() { throw new Error("Unexpected module load: " + route.module); },
        }));
      `;
      if (id === "\0" + hooksId) return `
        export * from "react";
        import { useSyncExternalStore as useStore } from "react";
        export function useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot = getSnapshot) {
          return useStore(subscribe, getSnapshot, getServerSnapshot);
        }
      `;
      if (id === "\0toolbar-session-backend") return `
        export const tauriBackend = () => ({ kind: "desktop", frame: null });
        export const webBackend = () => { throw new Error("Unexpected web backend initialization"); };
      `;
      if (id === "\0toolbar-session-platform") return 'export const OS = "linux", NATIVE_WINDOW_BUTTONS = false;';
      return null;
    },
  };
}

const session = {
  kind: "desktop",
  mode: "desktop",
  state: "live",
  hostPlatform: "windows",
  hostName: "Fixture host",
  code: "123456789",
  getVersion: () => 0,
  screen: {},
  stats: { fps: 30, kbps: 1000, direct: null },
  scaleMode: "fit",
  gamepadState: null,
  audioError: null,
  mouseMode: "auto",
  displays: [],
  viewOnlyLocked: false,
  micState: "ready",
  micEnabled: false,
  micLive: false,
  micError: null,
  cameraState: "available",
  cameraEnabled: false,
  cameraError: null,
  screenState: "available",
  screenEnabled: false,
  privacyState: "off",
  hostMute: false,
  audioEnabled: false,
} as unknown as RemoteSession;

for (const excluded of [false, true]) {
  test(`live SessionView toolbar with ${excluded ? "excluded" : "full"} modules`, async (context) => {
    const vite = await createTestServer({
      root,
      configFile: false,
      envFile: false,
      plugins: [fixtures(excluded ? excludedModules : []), react()],
      define: { "import.meta.env.RETE_DESKTOP": true },
      appType: "custom",
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    context.after(() => vite.close());
    const { SessionView } = await vite.ssrLoadModule("/src/components/SessionView.tsx") as
      typeof import("../src/components/SessionView.tsx");
    const { t } = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");
    const render = (changes: Partial<RemoteSession> = {}) =>
      renderToStaticMarkup(createElement(SessionView, { s: { ...session, ...changes } }));
    const hasButton = (html: string, key: MsgKey) => {
      const label = renderToStaticMarkup(createElement("button", { "aria-label": t(key) }))
        .match(/aria-label="[^"]*"/)?.[0];
      return label !== undefined && (html.match(/<button\b[^>]*>/g) ?? []).some((button) => button.includes(label));
    };
    const hasText = (html: string, key: MsgKey) => {
      const escaped = renderToStaticMarkup(createElement("span", null, t(key))).slice(6, -7);
      return html.replace(/<[^>]+>/g, "").includes(escaped);
    };

    const statusText = (html: string) =>
      (html.match(/<span\b[^>]*role="status"[^>]*>[^<]*<\/span>/g) ?? []).join(" ");

    const idle = render();
    for (const key of ["session.mic", "camera.title", "apps.alongside", "session.privacy",
      "session.soundMuted", "session.clipboard"] as const) {
      assert.equal(hasButton(idle, key), !excluded, key);
      if (excluded) assert.equal(hasText(idle, key), false, key);
    }
    for (const key of ["session.disconnect", "connect.viewOnly"] as const) {
      assert.ok(hasButton(idle, key), key);
    }
    assert.match(idle, /class="canvas-host(?:\s[^"]*)?"/);

    const active = render({
      micEnabled: true, micLive: true,
      cameraEnabled: true, cameraState: "streaming",
      screenEnabled: true, screenState: "streaming",
      privacyWanted: true, privacyState: "on",
      hostMute: true,
    });
    for (const key of ["session.micOn", "camera.sharing", "session.privacyOn"] as const) {
      assert.equal(hasButton(active, key), !excluded, key);
    }

    const peripheral = render({
      sid: 7, qualityConnection: 1, transportEpoch: 2,
      peripheral: {
        "media.mic": { module: "media.mic", approval: "pending", occupancy: "free", revoked: false },
        "media.camera": { module: "media.camera", approval: "approved", occupancy: "self", revoked: false },
      },
    });
    assert.match(peripheral, /data-testid="session-peripheral-status"/);
    assert.match(peripheral, /data-testid="session-peripheral-mic"/);
    assert.match(peripheral, /data-testid="session-peripheral-camera"/);
    assert.match(peripheral, /Approval requested/);
    assert.match(peripheral, /In use/);

    if (excluded) {
      assert.equal(hasButton(active, "camera.outputOn"), false);
      for (const key of ["session.micOn", "camera.sharing", "camera.outputOn", "privacy.on"] as const) {
        assert.ok(hasText(statusText(active), key), key);
      }
      assert.equal(hasButton(active, "session.hostMute"), false);
      assert.ok(hasText(statusText(active), "session.hostMute"));

      const warning = render({
        micError: "denied", cameraError: "denied", screenState: "failed",
        privacyWanted: true, privacyState: "screenOnly", privacyWarning: true, hostMuteFailed: true,
      });
      for (const key of ["session.mic", "camera.title", "session.privacy", "session.hostMute"] as const) {
        assert.equal(hasButton(warning, key), false, key);
      }
      for (const key of ["session.mic", "mic.local.denied", "camera.send", "camera.local.denied",
        "camera.screen", "camera.failed", "privacy.screenOnly", "audio.hostMuteFailed"] as const) {
        assert.ok(hasText(statusText(warning), key), key);
      }
      assert.match(warning, /role="alert"/);
    }
  });
}
