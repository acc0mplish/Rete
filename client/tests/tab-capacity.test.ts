import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session } from "../src/lib/store.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

async function capacityFixture(buildEnabled: boolean) {
  return createTestServer({
    root,
    configFile: false,
    envDir: false,
    define: {
      "import.meta.env.VITE_RETE_TABS": JSON.stringify(buildEnabled ? "1" : "0"),
      "import.meta.env.VITE_RETE_PROFILES": '"0"',
    },
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react(), {
      name: "tab-capacity-fixtures",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "capacity-ssr-react") return "\0capacity-ssr-react";
        if (id === "virtual:rete-module-routes") return "\0capacity-routes";
        if (!importer?.includes("/src/")) return;
        if (id === "./api" || id === "../lib/api") return "\0capacity-api";
        if (id === "./tab-close" || id === "../lib/tab-close") return "\0capacity-gate";
        if (id === "../lib/actions") return "\0capacity-actions";
        if (id === "../modules/lazy") return "\0capacity-lazy";
      },
      transform(code, id) {
        if (/\/src\/lib\/(store|i18n)\.ts$/.test(id)) {
          return code.replace('from "react"', 'from "capacity-ssr-react"');
        }
      },
      load(id) {
        switch (id) {
          case "\0capacity-routes":
            return 'export const BUILD_PROFILE = "full"; export const EXCLUDED_MODULE_IDS = [];';
          case "\0capacity-api":
            return 'export const api = { kind: "web" };';
          case "\0capacity-gate":
            return `let enabled = true;
              export const tabsEnabled = () => enabled;
              export const setTabsEnabled = value => { enabled = value; };`;
          case "\0capacity-actions":
            return `export const cancelConnect = () => {};
              export const openSession = () => {};
              export const openTerminal = () => {};
              export const resetDraft = () => {};`;
          case "\0capacity-lazy":
            return "export const ExtensionPositionPicker = () => null;";
          case "\0capacity-ssr-react":
            // SSR reads the current store and locale snapshots without mounting browser subscriptions.
            return `export * from "react";
              export const useSyncExternalStore = (_subscribe, snapshot) => snapshot();`;
        }
      },
    }],
  });
}

function session(index: number): Session {
  return {
    id: `fixture-${index}`, kind: "desktop", server: "relay.invalid", sid: index + 1,
    code: String(100000 + index), hostName: "Fixture device", mode: "desktop", state: "live",
    setVisible() {}, setForeground() {}, dispose() {},
  } as Session;
}

function capacityMarkup(markup: string): string {
  return markup.match(/<([\w-]+)\b[^>]*data-testid="tab-capacity"[^>]*>.*?<\/\1>/)?.[0] ?? "";
}

test("tab limit errors are identified by origin in both locales", async (t) => {
  const vite = await capacityFixture(true);
  t.after(() => vite.close());
  const limits = await vite.ssrLoadModule("/src/lib/tab-limit.ts") as typeof import("../src/lib/tab-limit.ts");
  const i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");

  for (const lang of ["en", "ko"] as const) {
    i18n.setLang(lang);
    const problem = limits.tabLimitProblem();
    assert.equal(problem.kind, "failed");
    assert.equal(limits.isTabLimitProblem(problem), true);
    for (const other of [{ ...problem }, { kind: "failed", detail: "Synthetic failure" }, problem.detail, null, undefined]) {
      assert.equal(limits.isTabLimitProblem(other), false);
    }
  }
});

for (const buildEnabled of [true, false]) {
  test(`ConnectCard capacity with tabs build ${buildEnabled ? "ON" : "OFF"}`, async (t) => {
    const vite = await capacityFixture(buildEnabled);
    t.after(() => vite.close());
    const gate = await vite.ssrLoadModule("\0capacity-gate") as { setTabsEnabled(value: boolean): void };
    const { ConnectCard } = await vite.ssrLoadModule("/src/components/ConnectCard.tsx") as typeof import("../src/components/ConnectCard.tsx");
    const { store } = await vite.ssrLoadModule("/src/lib/store.ts") as typeof import("../src/lib/store.ts");
    const { setLang } = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");
    const { tabLimitProblem } = await vite.ssrLoadModule("/src/lib/tab-limit.ts") as typeof import("../src/lib/tab-limit.ts");
    const render = () => renderToStaticMarkup(createElement(ConnectCard));
    const capacity = () => capacityMarkup(render());

    assert.doesNotMatch(render(), /data-testid="tab-capacity"/);
    store.add(session(0));
    store.goHome();
    if (!buildEnabled) {
      assert.doesNotMatch(render(), /data-testid="tab-capacity"/);
      return;
    }

    gate.setTabsEnabled(false);
    assert.doesNotMatch(render(), /data-testid="tab-capacity"/);
    gate.setTabsEnabled(true);

    function fill() {
      const tabs = Array.from({ length: 7 }, (_, i) => session(i + 1));
      for (const tab of tabs) store.add(tab);
      const hidden = tabs[6];
      const sent = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
      let confirm!: () => void, disposing = false;
      Object.assign(hidden, {
        requestHiddenDisconnect(done: () => void) { confirm = done; return sent.promise; },
        dispose() { disposing = true; return released.promise; },
      });
      store.parkTab(hidden);
      store.goHome();
      return async (remaining: 1 | 7) => {
        if (remaining === 1) for (const tab of tabs.slice(0, 6)) store.remove(tab.id);
        store.remove(hidden.id);
        const pending = remaining === 1 ? /2\/8/ : /8\/8/;
        assert.match(capacity(), pending);
        sent.resolve();
        await sent.promise;
        assert.match(capacity(), pending);
        assert.equal(disposing, false);
        Object.assign(hidden, { state: "closed", sid: null });
        confirm();
        assert.equal(disposing, true);
        assert.match(capacity(), pending);
        released.resolve();
        await released.promise;
        assert.match(capacity(), remaining === 1 ? /1\/8/ : /7\/8/);
      };
    }

    for (const [lang, hiddenZero, hiddenOne, close, hiding] of [
      ["en", /0 hidden/i, /1 hidden/i, /close a tab/i, /hiding a tab does not free up space/i],
      ["ko", /숨긴 탭\s*0개/, /숨긴 탭\s*1개/, /탭을 닫으세요/, /숨겨도 자리가 나지 않습니다/],
    ] as const) {
      setLang(lang);
      assert.match(capacity(), /role="status"/);
      assert.match(capacity(), /1\/8/);
      assert.match(capacity(), hiddenZero);
      assert.doesNotMatch(capacity(), close);

      const closeHidden = fill();
      assert.match(capacity(), /8\/8/);
      assert.match(capacity(), hiddenOne);
      assert.match(capacity(), close);
      assert.match(capacity(), hiding);
      await closeHidden(1);
    }

    setLang("en");
    const closeHidden = fill();
    const limitError = tabLimitProblem();
    store.patchDraft({ error: limitError });
    assert.match(render(), /id="connect-error"/);
    await closeHidden(7);
    const belowLimit = render();
    assert.match(capacityMarkup(belowLimit), /7\/8/);
    assert.match(capacityMarkup(belowLimit), /0 hidden/i);
    assert.doesNotMatch(capacityMarkup(belowLimit), /close a tab/i);
    assert.doesNotMatch(belowLimit, /id="connect-error"/);

    assert.equal(store.get().draft.error, limitError);

    const ordinaryError = { ...limitError };
    store.patchDraft({ error: ordinaryError });
    assert.match(render(), /id="connect-error"/);
    assert.equal(store.get().draft.error, ordinaryError);
  });
}
