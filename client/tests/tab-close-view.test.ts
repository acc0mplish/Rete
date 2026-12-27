import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/TabCloseDialog.tsx";
import type { Session } from "../src/lib/store";

test("tab-close dialog shows the targeted connection and isolates modal keys", async (test) => {
  const source = "/src/components/TabCloseDialog.tsx";
  const fixtureId = "\0tab-close-view-fixture";
  const imports = new Set(["../lib/actions", "../lib/api", "../lib/messages", "../lib/store", "../lib/tab-close"]);
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react(), {
      name: "tab-close-view-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        if (importer?.endsWith(source) && imports.has(id)) return fixtureId;
      },
      load(id) {
        if (id !== fixtureId) return;
        return `
          export const api = { kind: "desktop" };
          export const fmtCode = code => code;
          export const sessionStateText = session => session.state;
          export const store = {};
          export const useStore = () => null;
          export const useSession = () => {};
          export const useSessionTitle = session => session.hostName;
          export const useTabClose = () => ({
            id: "target", kind: "terminal", hostName: "Test device",
            code: "123456", server: "relay.invalid", state: "live"
          });
          export const resolveTabClose = () => {};
        `;
      },
    }],
  });
  test.after(() => vite.close());
  const view = await vite.ssrLoadModule(source) as typeof View;
  const i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");

  await test.test("names the same target in both languages and defaults to Cancel", () => {
    for (const [lang, cancel, state, terminal] of [
      ["en", "Cancel", "Connected", "does not send a command to end the remote terminal process"],
      ["ko", "취소", "연결됨", "원격 터미널 프로세스 종료 명령은 보내지 않습니다"],
    ] as const) {
      i18n.setLang(lang);
      const markup = renderToStaticMarkup(createElement(view.TabCloseDialog));
      assert.match(markup, /<dialog[^>]*aria-labelledby="tab-close-title"/);
      assert.match(markup, /<dd>Test device<\/dd>.*<dd>relay\.invalid<\/dd>.*<dd>123456<\/dd>/);
      assert.ok(markup.includes(`<dd>${state}</dd>`));
      assert.ok(markup.includes(terminal));
      assert.match(markup, new RegExp(`<button[^>]*autofocus=""[^>]*>${cancel}</button>`, "i"));
    }
    assert.equal(view.tabConnectionState({ state: "waiting" } as Session), "waiting");
  });

  await test.test("waits for Escape release and swallows held activation keys after dismissal", () => {
    const host = new EventTarget();
    const panel = Object.assign(new EventTarget(), { open: true });
    let canceled = 0;
    const guard = view.guardTabCloseKeys(host as Window, panel as unknown as HTMLDialogElement, true, () => {
      canceled++;
      panel.open = false;
    });
    let forwarded = 0;
    host.addEventListener("keydown", () => forwarded++);
    host.addEventListener("keyup", () => forwarded++);
    function key(type: string, key: string, details = {}) {
      const event = Object.assign(new Event(type, { cancelable: true }), { key, code: key, ...details });
      host.dispatchEvent(event);
      return event.defaultPrevented;
    }

    assert.equal(key("keydown", "F5"), true);
    assert.equal(key("keydown", "w", { ctrlKey: true }), true);
    assert.equal(key("keydown", "Tab", { ctrlKey: true }), true);
    assert.equal(key("keydown", "Tab"), false);
    assert.equal(key("keydown", "Escape", { isComposing: true }), true);
    key("keyup", "Escape");
    assert.equal(canceled, 0);

    key("keydown", "Enter");
    key("keydown", "Escape");
    key("keydown", "Escape", { repeat: true });
    assert.equal(canceled, 0);
    key("keyup", "Escape");
    assert.equal(canceled, 1);
    assert.equal(key("keydown", "Enter", { repeat: true }), true);
    assert.equal(key("keyup", "Enter"), true);
    assert.equal(forwarded, 0);

    assert.equal(key("keydown", "Enter"), false);
    assert.equal(forwarded, 1);
    guard.dispose();
  });
});
