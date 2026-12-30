import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AppInfo, QualitySettings } from "../src/lib/api.ts";
import type { DesktopMode, SessionState } from "../src/lib/session.ts";
import type { Session } from "../src/lib/store.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const primary = "primary.example:443";
const secondary = "secondary.example:443";
const quality: QualitySettings = { fps: 30, bitrateKbps: 4000, maxShort: 1080, adaptive: true, codec: "h264" };

async function setup(t: TestContext, flag: "0" | "1", excluded: string[] = []) {
  const calls: string[] = [];
  let nextId = 0;
  let openGate: Promise<void> | undefined;
  let terminalGate: Promise<void> | undefined;
  let screenGate: Promise<{ width: number; height: number }> | undefined;

  function session(server: string, code: string, mode: DesktopMode | "terminal", state: SessionState) {
    return {
      id: `fixture-${++nextId}`, server, code, mode, initialMode: mode, state,
      kind: mode === "terminal" ? "terminal" : "desktop",
      settings: quality, hostName: code, sid: state === "live" ? nextId : null,
      hostKey: state === "live" ? code.padStart(64, "a") : null, viewOnly: mode === "viewOnly",
      displays: [{ index: 0, name: "Screen" }], shown: [0], currentDisplay: 0, allDisplays: false,
      scaleMode: "fit", zoom: 1, setVisible() {}, setForeground() {},
      dispose() { calls.push(`dispose:${this.id}`); },
      async open() {
        calls.push(`open:${mode}:${code}`);
        await openGate;
      },
    } as Session;
  }

  function construct(server: string, code: string, mode: DesktopMode | "terminal") {
    calls.push(`construct:${mode}:${code}`);
    return session(server, code, mode, "waiting");
  }

  const mocks = {
    api: {
      kind: "web",
      frame: {
        monitorSize() {
          calls.push("monitorSize");
          return screenGate ?? Promise.resolve({ width: 1920, height: 1080 });
        },
      },
      serverSettings: {
        open(server: string) {
          calls.push(`relay:${server}`);
          return {
            serverStatus: async () => ({ state: "connecting" }),
            onServerStatus: () => () => {},
            onHostOnline: () => () => {},
            dispose() { calls.push(`relay-dispose:${server}`); },
          };
        },
      },
    },
    toProblem(error: unknown) { throw error; },
    RemoteSession: function (target: { server: string }, code: string, _settings: QualitySettings,
      _saved: unknown, _pairing: unknown, mode: DesktopMode) {
      return construct(target.server, code, mode);
    },
    async loadModuleEntry(id: string) {
      calls.push(`load:${id}`);
      assert.equal(id, "terminal");
      await terminalGate;
      return {
        Session: function (target: { server: string }, code: string) {
          return construct(target.server, code, "terminal");
        },
      };
    },
  };
  const globals = globalThis as typeof globalThis & { __reteTabLimitFixture?: typeof mocks };
  globals.__reteTabLimitFixture = mocks;
  t.after(() => { delete globals.__reteTabLimitFixture; });

  const vite = await createTestServer({
    root, configFile: false, envDir: false,
    define: { "import.meta.env.VITE_RETE_TABS": JSON.stringify(flag) },
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "tab-limit-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "virtual:rete-module-routes") return "\0tab-limit-routes";
        if (id === "./api" && importer?.includes("/src/lib/")) return "\0tab-limit-api";
        if (id === "./session" && importer?.endsWith("/src/lib/actions.ts")) return "\0tab-limit-session";
        if (id === "../modules/runtime" && importer?.endsWith("/src/lib/terminal-open.ts")) {
          return "\0tab-limit-runtime";
        }
      },
      load(id) {
        switch (id) {
          case "\0tab-limit-routes":
            return `export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)};`;
          case "\0tab-limit-api":
            return "export const { api, toProblem } = globalThis.__reteTabLimitFixture;";
          case "\0tab-limit-session":
            return "export const { RemoteSession } = globalThis.__reteTabLimitFixture;";
          case "\0tab-limit-runtime":
            return "export const { loadModuleEntry } = globalThis.__reteTabLimitFixture;";
        }
      },
    }],
  });
  t.after(() => vite.close());

  const actions = await vite.ssrLoadModule("/src/lib/actions.ts") as typeof import("../src/lib/actions.ts");
  const { store } = await vite.ssrLoadModule("/src/lib/store.ts") as typeof import("../src/lib/store.ts");
  const { tabsEnabled } = await vite.ssrLoadModule("/src/lib/tab-close.ts") as typeof import("../src/lib/tab-close.ts");
  const { setLang } = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");
  assert.equal(tabsEnabled(), flag === "1" && excluded.length === 0);

  store.configureServers({ server: primary } as AppInfo, {
    server: primary, fingerprint: "", relays: [{ name: "Secondary", server: secondary, fingerprint: "" }],
  });

  function seed(code: string, mode: DesktopMode | "terminal" = "desktop",
    state: SessionState = "live", server = primary) {
    const tab = session(server, code, mode, state);
    store.add(tab);
    return tab;
  }

  function fill(slots: number) {
    while (store.get().sessions.length < slots) seed(String(100000 + store.get().sessions.length));
    store.setView("home");
  }

  return {
    ...actions, calls, store, setLang, seed, fill,
    holdOpen() {
      const gate = Promise.withResolvers<void>();
      openGate = gate.promise;
      return gate.resolve;
    },
    holdTerminal() {
      const gate = Promise.withResolvers<void>();
      terminalGate = gate.promise;
      return gate.resolve;
    },
    holdScreen() {
      const gate = Promise.withResolvers<{ width: number; height: number }>();
      screenGate = gate.promise;
      return () => gate.resolve({ width: 1920, height: 1080 });
    },
  };
}

function assertLimit(
  draft: ReturnType<typeof import("../src/lib/store.ts").store.get>["draft"],
  language: "en" | "ko",
) {
  assert.equal(draft.busy, false);
  assert.equal(draft.pairing, "");
  assert.equal(draft.error?.kind, "failed");
  const detail = draft.error.detail;
  assert.match(detail, /8/);
  assert.match(detail, language === "en" ? /hidden/i : /숨/);
  assert.match(detail, language === "en" ? /close.+tab.*try again/i : /탭.*닫.*다시/);
}

test("the eighth mixed tab fits, including parked, waiting and retained closed tabs", async (t) => {
  const { calls, store, seed, fill, openSession, openTerminal, closeTab, setLang } = await setup(t, "1");
  const parked = seed("200001", "viewOnly");
  store.parkTab(parked);
  seed("200002", "extension", "closed");
  seed("200003", "terminal", "waiting");
  seed("200004", "application");
  fill(7);

  await openSession("200005", quality);
  assert.equal(store.get().sessions.length, 8);
  assert.deepEqual(store.get().parkedTabs, [parked]);
  assert.deepEqual(calls.splice(0), ["construct:desktop:200005", "open:desktop:200005"]);
  store.setView("home");
  const { sessions, parkedTabs } = store.get();

  setLang("en");
  store.patchDraft({ pairing: "654321" });
  await openSession("200006", quality, { pairing: "654321" });
  assertLimit(store.get().draft, "en");

  setLang("ko");
  await openSession("200004", quality, { mode: "application" });
  assertLimit(store.get().draft, "ko");
  await openTerminal("200003", { pairing: "654321" });
  assertLimit(store.get().draft, "ko");
  assert.equal(store.get().sessions, sessions);
  assert.equal(store.get().parkedTabs, parkedTabs);
  assert.deepEqual(calls, []);

  Object.assign(parked, { state: "closed", sid: null });
  closeTab(parked.id);
  await openTerminal("200003");
  assert.equal(store.get().sessions.length, 8);
  assert.equal(store.get().sessions.filter((tab) => tab.code === "200003").length, 2);
  assert.deepEqual(calls, [`dispose:${parked.id}`, "load:terminal", "construct:terminal:200003", "open:terminal:200003"]);
});

test("full capacity permits same-mode reuse and closed replacement", async (t) => {
  const { calls, store, seed, fill, openSession, setLang } = await setup(t, "1");
  const active = seed("200001");
  store.parkTab(active);
  const closed = seed("200002", "viewOnly", "closed");
  store.parkTab(closed);
  const stale = seed("200003");
  stale.sid = null;
  store.parkTab(stale);
  fill(8);
  const original = store.get().sessions;
  await openSession(stale.code, quality);
  assert.equal(store.get().view, "home");
  assert.ok(store.get().parkedTabs.includes(stale));
  setLang("en");
  await openSession(active.code, quality, { mode: "viewOnly" });
  assertLimit(store.get().draft, "en");
  await openSession(closed.code, quality);
  assertLimit(store.get().draft, "en");
  assert.equal(store.get().sessions, original);
  assert.deepEqual(calls, []);

  await openSession(active.code, quality);
  assert.equal(store.get().view, active.id);
  assert.equal(store.get().sessions, original);
  assert.deepEqual(calls, []);

  await openSession(closed.code, quality, { mode: "viewOnly" });
  const current = store.get().sessions;
  assert.deepEqual(current.slice(0, -1), original.filter((tab) => tab !== closed));
  assert.equal(current.length, 8);
  assert.ok(!store.get().parkedTabs.includes(closed));
  assert.notEqual(current.at(-1), closed);
  assert.equal(current.at(-1)?.code, closed.code);
  assert.deepEqual(calls, [`dispose:${closed.id}`, "construct:viewOnly:200002", "open:viewOnly:200002"]);
});

test("reopening from another relay at capacity preserves selection, links and tabs", async (t) => {
  const { calls, store, seed, fill, closeTab, reopenLast, setLang } = await setup(t, "1");
  closeTab(seed("200001", "desktop", "closed", secondary).id);
  fill(8);
  calls.length = 0;
  setLang("en");
  const before = store.get();
  assert.equal(before.selectedServer, primary);
  assert.equal(before.recent[0]?.server, secondary);
  assert.equal(before.servers.find((relay) => relay.server === secondary)?.link, null);

  reopenLast();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const after = store.get();
  assertLimit(after.draft, "en");
  assert.equal(after.selectedServer, before.selectedServer);
  assert.equal(after.servers, before.servers);
  assert.equal(after.sessions, before.sessions);
  assert.equal(after.parkedTabs, before.parkedTabs);
  assert.equal(after.recent, before.recent);
  assert.deepEqual(calls, []);
});

test("a canceled terminal load cannot construct or replace a newer in-flight connection", async (t) => {
  const { calls, store, fill, holdTerminal, holdOpen, openSession, openTerminal, cancelConnect } = await setup(t, "1");
  fill(7);
  const releaseTerminal = holdTerminal();
  const terminal = openTerminal("200001", { pairing: "654321" });
  assert.equal(store.get().draft.busy, true);
  assert.deepEqual(calls, ["load:terminal"]);

  cancelConnect();
  assert.equal(store.get().draft.busy, false);
  assert.equal(store.get().draft.pairing, "");
  assert.equal(store.get().draft.error, null);
  const releaseOpen = holdOpen();
  const desktop = openSession("200002", quality, { pairing: "123456" });
  const pending = store.get().draft;
  assert.equal(pending.busy, true);
  await openSession("200003", quality);
  await openTerminal("200004");
  releaseTerminal();
  await terminal;
  assert.equal(store.get().draft, pending);
  assert.equal(store.get().sessions.length, 7);
  assert.deepEqual(calls, ["load:terminal", "construct:desktop:200002", "open:desktop:200002"]);

  releaseOpen();
  await desktop;
  assert.equal(store.get().sessions.length, 8);
  assert.equal(store.get().sessions.at(-1)?.code, "200002");
  assert.equal(store.get().draft.busy, false);
});

test("extension screen lookup cannot admit a ninth tab after another open wins", async (t) => {
  const { calls, store, fill, holdScreen, openSession } = await setup(t, "1");
  fill(7);
  const releaseScreen = holdScreen();
  const extension = openSession("200001", quality, { mode: "extension" });
  assert.deepEqual(calls, ["monitorSize"]);
  await openSession("200002", quality);
  assert.equal(store.get().sessions.length, 8);
  const full = store.get();
  releaseScreen();
  await extension;
  assert.equal(store.get().sessions, full.sessions);
  assert.equal(store.get().view, full.view);
  assert.deepEqual(calls, ["monitorSize", "construct:desktop:200002", "open:desktop:200002"]);
});

for (const { label, flag, excluded } of [
  { label: "build flag off", flag: "0", excluded: [] },
  { label: "runtime owner excluded", flag: "1", excluded: ["console.web"] },
] as const) {
  test(`${label} preserves opening beyond eight tabs`, async (t) => {
    const { store, fill, openSession, openTerminal } = await setup(t, flag, [...excluded]);
    fill(8);
    await openSession("200001", quality, { mode: "application" });
    await openTerminal("200002");
    assert.equal(store.get().sessions.length, 10);
    assert.equal(store.get().sessions.at(-2)?.mode, "application");
    assert.equal(store.get().sessions.at(-1)?.kind, "terminal");
    assert.equal(store.get().draft.error, null);
  });
}
