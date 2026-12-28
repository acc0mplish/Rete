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
  const parkedSource = "/src/components/ParkedTabs.tsx";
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
        if ((importer?.endsWith(source) || importer?.endsWith(parkedSource)) && imports.has(id)) return fixtureId;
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
          export const useSessionTitle = session => session.number == null
            ? session.hostName : "#" + session.number + " · " + session.hostName;
          export const tabsEnabled = () => true;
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

  await test.test("identifies multiple hidden connections with the same device code", async () => {
    const parked = await vite.ssrLoadModule(parkedSource) as typeof import("../src/components/ParkedTabs.tsx");
    const common = { hostName: "Test device", code: "123456", server: "relay.invalid", state: "live" };
    const terminal = { ...common, kind: "terminal", number: 7 } as Session;
    const app = { ...common, mode: "application", application: true, appWindow: { title: "Test window" } } as Session;
    for (const [lang, connection, restore] of [
      ["en", "Connection", "Restore tab"],
      ["ko", "연결", "탭 복원"],
    ] as const) {
      i18n.setLang(lang);
      const row = (target: Session, number: number) =>
        renderToStaticMarkup(createElement(parked.ParkedTabRow, { target, number, restore() {} }));
      const first = row(terminal, 1);
      const second = row(app, 2);
      assert.match(first, /#7 · Test device/);
      assert.match(second, /Test window/);
      assert.ok(first.includes(`${restore} · ${connection} 1 · ${i18n.t("terminal.label")}`));
      assert.ok(second.includes(`${restore} · ${connection} 2 · ${i18n.t("connect.application")}`));
      assert.match(first, /data-testid="parked-tabs-restore"/);
    }
  });

  for (const first of [0, 1]) {
    await test.test(`release in the other dialog drains keys and disarms Escape (first panel ${first})`, () => {
      const host = new EventTarget();
      const panels = [0, 1].map(index => Object.assign(new EventTarget(), { open: index === first }));
      const canceled: number[] = [];
      const guards = panels.map((panel, index) => view.guardTabCloseKeys(
        host as Window, panel as unknown as HTMLDialogElement, true, () => canceled.push(index),
      ));
      const forwarded: string[] = [];
      for (const type of ["keydown", "keyup"]) host.addEventListener(type, () => forwarded.push(type));
      function key(type: string, key: string, repeat = false) {
        host.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { key, code: key, repeat }));
      }
      key("keydown", "Enter");
      panels[first].open = false;
      guards[first].disarm();
      const next = 1 - first;
      panels[next].open = true;
      key("keydown", "Enter", true);
      key("keydown", "Escape");
      key("keyup", "Enter");
      key("keyup", "Escape");
      assert.deepEqual(canceled, []);
      key("keydown", "Escape");
      key("keyup", "Escape");
      assert.deepEqual(canceled, [next]);
      panels[next].open = false;
      guards[next].disarm();
      assert.deepEqual(forwarded, []);
      key("keydown", "Enter");
      key("keyup", "Enter");
      assert.deepEqual(forwarded, ["keydown", "keyup"]);
      guards.forEach(guard => guard.dispose());
    });
  }

  await test.test("blur disarms Escape and IME but shields Ctrl+PageDown through dismissal until keyup", () => {
    const host = new EventTarget();
    const panel = Object.assign(new EventTarget(), { open: true });
    const guard = view.guardTabCloseKeys(host as Window, panel as unknown as HTMLDialogElement, true, () => {
      panel.open = false;
    });
    const forwarded: string[] = [];
    for (const type of ["keydown", "keyup"]) host.addEventListener(type, () => forwarded.push(type));
    function key(type: string, key: string, repeat = false) {
      const event = Object.assign(new Event(type, { cancelable: true }), {
        key, code: key, ctrlKey: key === "PageDown", repeat,
      });
      host.dispatchEvent(event);
      return event.defaultPrevented;
    }

    key("keydown", "Escape");
    host.dispatchEvent(new Event("blur"));
    key("keyup", "Escape");
    assert.equal(panel.open, true);

    key("keydown", "PageDown");
    panel.dispatchEvent(new Event("compositionstart"));
    host.dispatchEvent(new Event("blur"));
    panel.dispatchEvent(new Event("cancel", { cancelable: true }));
    assert.equal(panel.open, false);
    assert.equal(key("keydown", "PageDown", true), true);
    assert.equal(key("keyup", "PageDown"), true);
    assert.deepEqual(forwarded, []);
    assert.equal(key("keydown", "PageDown"), false);
    assert.deepEqual(forwarded, ["keydown"]);
    guard.dispose();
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
    panel.open = true;
    key("keydown", " ");
    panel.open = false;
    guard.disarm();
    assert.equal(key("keydown", " ", { repeat: true }), true);
    assert.equal(key("keydown", " "), true);
    assert.equal(key("keyup", " "), true);
    assert.equal(forwarded, 1);
    assert.equal(key("keydown", " "), false);
    assert.equal(forwarded, 2);
    guard.dispose();
  });
});
