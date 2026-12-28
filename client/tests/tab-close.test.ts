import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestServer } from "./vite-test-cache.ts";
import type * as TabClose from "../src/lib/tab-close";
import type { Session } from "../src/lib/store";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = "/src/lib/tab-close.ts";
const fixtureId = "\0tab-close-fixture";
const imports = new Set(["react", "virtual:rete-module-routes", "../modules/ui-registry", "./store", "./actions", "./api"]);

function session(id: string, kind: Session["kind"] = "desktop", state: Session["state"] = "live"): Session {
  return { id, kind, state } as Session;
}

test("tab close uses the current session object and the existing close action", async (t) => {
  const target = session("target");
  const neighbor = session("neighbor", "terminal");
  const listeners = new Set<() => void>();
  const closeCalls: [string, string][] = [];
  const parkCalls: Session[] = [];
  const state = { sessions: [target, neighbor], parkedTabs: [] as Session[], view: target.id, confirm: false };
  const fixture = {
    api: { kind: "web" },
    excluded: [] as string[],
    registrations: new Map([["console.web", true], ["core.ui-shell", true]]),
    update(patch: Partial<typeof state>) {
      Object.assign(state, patch);
      listeners.forEach((listener) => listener());
    },
  };
  const mocks = {
    BUILD_PROFILE: "full",
    EXCLUDED_MODULE_IDS: fixture.excluded,
    api: fixture.api,
    moduleUiRegistration(id: string) {
      const defaultEnabled = fixture.registrations.get(id);
      return defaultEnabled === undefined ? undefined : { manifest: { defaultEnabled } };
    },
    isDesktop: (s: Session) => s.kind === "desktop",
    closeTab: (id: string) => { closeCalls.push([id, state.view]); },
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => Session | null) => getSnapshot(),
    store: {
      get: () => state,
      setView: (view: string) => fixture.update({ view }),
      parkTab: (session: Session) => { parkCalls.push(session); },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
  const globals = globalThis as typeof globalThis & { __reteTabCloseMocks?: typeof mocks };
  globals.__reteTabCloseMocks = mocks;
  t.after(() => { delete globals.__reteTabCloseMocks; });

  const vite = await createTestServer({
    root,
    configFile: false,
    envFile: false,
    define: { "import.meta.env.VITE_RETE_TABS": '"1"' },
    ssr: { noExternal: ["react"] },
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "tab-close-mocks",
      enforce: "pre",
      resolveId(id, importer) {
        if (importer?.endsWith(source) && imports.has(id)) return fixtureId;
      },
      load(id) {
        if (id === fixtureId) {
          return `export const { ${Object.keys(mocks).join(", ")} } = globalThis.__reteTabCloseMocks;`;
        }
      },
    }],
  });
  t.after(() => vite.close());
  const { tabsEnabled, requestTabClose, useTabClose, resolveTabClose } =
    await vite.ssrLoadModule(source) as typeof TabClose;

  await t.test("requires a registered, enabled, nonexcluded owner for the platform", () => {
    assert.equal(tabsEnabled(), true);
    fixture.excluded.push("console.web");
    assert.equal(tabsEnabled(), false);
    fixture.api.kind = "desktop";
    assert.equal(tabsEnabled(), true);
    fixture.registrations.set("core.ui-shell", false);
    assert.equal(tabsEnabled(), false);
    fixture.registrations.delete("core.ui-shell");
    assert.equal(tabsEnabled(), false);
    fixture.registrations.set("core.ui-shell", true);
    fixture.api.kind = "web";
    fixture.excluded.pop();
  });

  await t.test("cancel and duplicate requests preserve the current view and connections", () => {
    requestTabClose(target);
    requestTabClose(neighbor);
    resolveTabClose(neighbor, "disconnect");
    assert.equal(useTabClose(), target);
    resolveTabClose(target, "cancel");
    assert.equal(useTabClose(), null);
    assert.equal(listeners.size, 0);
    assert.equal(state.view, target.id);
    assert.deepEqual(closeCalls, []);
  });

  await t.test("keep parks the requested object without navigating or invoking close", () => {
    requestTabClose(neighbor);
    resolveTabClose(neighbor, "keep");
    assert.equal(state.view, target.id);
    requestTabClose(target);
    resolveTabClose(target, "keep");
    assert.equal(state.view, target.id);
    assert.deepEqual(parkCalls.splice(0), [neighbor, target]);
    assert.deepEqual(closeCalls, []);
  });

  await t.test("keep checks tab availability again before parking", () => {
    requestTabClose(target);
    fixture.excluded.push("console.web");
    resolveTabClose(target, "keep");
    fixture.excluded.pop();
    assert.deepEqual(parkCalls, []);
    assert.equal(useTabClose(), null);
  });

  await t.test("disconnect goes home for an active tab or the last desktop in grid", () => {
    const parked = session("parked");
    fixture.update({ sessions: [target, neighbor, parked], parkedTabs: [parked] });
    for (const view of [target.id, neighbor.id, "grid"]) {
      fixture.update({ view });
      requestTabClose(target);
      resolveTabClose(target, "disconnect");
    }
    assert.deepEqual(closeCalls.splice(0), [[target.id, "home"], [target.id, neighbor.id], [target.id, "home"]]);
    fixture.update({ sessions: [target, neighbor], parkedTabs: [] });
  });

  await t.test("closed tabs skip confirmation, including the last grid desktop", () => {
    const closed = session("closed", "desktop", "closed");
    const parked = session("parked");
    fixture.update({ sessions: [closed, neighbor, parked], parkedTabs: [parked], view: "grid" });
    requestTabClose(closed);
    assert.equal(useTabClose(), null);
    assert.deepEqual(closeCalls.splice(0), [[closed.id, "home"]]);
    fixture.update({ sessions: [target, neighbor], parkedTabs: [] });
  });

  await t.test("existing confirms block requests and new confirms withdraw them", () => {
    fixture.update({ confirm: true });
    requestTabClose(neighbor);
    assert.equal(useTabClose(), null);
    fixture.update({ confirm: false });
    requestTabClose(neighbor);
    fixture.update({ confirm: true });
    fixture.update({ confirm: false });
    resolveTabClose(neighbor, "keep");
    assert.equal(useTabClose(), null);
    assert.equal(listeners.size, 0);
    assert.deepEqual(closeCalls, []);
    assert.deepEqual(parkCalls, []);
  });

  await t.test("removal or same-ID replacement withdraws the request", () => {
    const replacement = session(target.id);
    for (const sessions of [[neighbor], [replacement, neighbor]]) {
      fixture.update({ sessions: [target, neighbor] });
      requestTabClose(target);
      fixture.update({ sessions });
      requestTabClose(target);
      resolveTabClose(target, "keep");
      assert.equal(useTabClose(), null);
      assert.equal(listeners.size, 0);
    }
    assert.deepEqual(closeCalls, []);
    assert.deepEqual(parkCalls, []);
  });

  await t.test("rechecks identity after navigating home before disconnect", () => {
    const replacement = session(target.id);
    fixture.update({ sessions: [target, neighbor], view: target.id });
    const replace = () => {
      if (state.view === "home") state.sessions = [replacement, neighbor];
    };
    listeners.add(replace);
    requestTabClose(target);
    resolveTabClose(target, "disconnect");
    listeners.delete(replace);
    assert.equal(state.view, "home");
    assert.equal(useTabClose(), null);
    assert.deepEqual(closeCalls, []);
  });
});
