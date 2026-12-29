import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import type { AppInfo, Command, DisplayInfo, QualitySettings } from "../src/lib/api.ts";
import type { RemoteSession } from "../src/lib/session.ts";
import type { TerminalSession } from "../src/lib/terminal.ts";
import { RemoteInput } from "../src/lib/input.ts";
import { fitSize } from "../src/lib/fit.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";
import { createTestServer } from "./vite-test-cache.ts";
const server = "primary.example:443";
const quality: QualitySettings = { fps: 30, bitrateKbps: 4000, maxShort: 1080, adaptive: true, codec: "h264" };
const display = (index: number): DisplayInfo => ({
  index, name: "Screen " + index, x: index * 800, y: 0, width: 800, height: 600, primary: !index,
});
const identity = { server, code: "123456", sid: 7, state: "live", hostKey: "ab".repeat(32), closedReason: null } as const;
function desktop() {
  const commands: Command[] = [];
  const sandbox = { api: { kind: "desktop" }, RemoteInput, fitSize, queueMicrotask, clearTimeout, setTimeout };
  const prototype = vm.runInNewContext(viewerFitSessionSource() + "\nRemoteSession.prototype", sandbox);
  // Keep the production input, foreground, fit, emit and mode paths. No media or relay.
  const s = Object.assign(Object.create(prototype), identity, {
    id: "desktop", kind: "desktop", mode: "desktop", initialMode: "desktop", settings: quality,
    viewOnlyLocked: null, viewOnlyPending: false, annotating: false, tabHidden: false,
    scaleMode: "native", zoom: 1.5, screen: new EventTarget(), foreground: false, interactive: false,
    displays: [display(0)], currentDisplay: 0, shown: [0], allDisplays: false, canvasHome: [null],
    version: 0, listeners: new Set(), popouts: new Map(), gamepadClaimed: false, gamepadState: null,
    link: { async command(command: Command) { commands.push(structuredClone(command)); } },
    setVisible() {}, layout() {}, layoutMain() {}, restorePendingMonitorWindows() {},
    stopUsbVideo() {}, syncMic() {}, syncAudio() {}, dispose() {},
  });
  s.input = s.newInput(s.screen);
  function detach(index: number) {
    const popout = { screen: new EventTarget(), hidden: false, closed: false };
    const input: RemoteInput = s.newInput(popout.screen);
    const info = display(index);
    s.displays.push(info);
    s.shown.push(index);
    s.canvasHome.push(popout);
    s.popouts.set(info.name, { name: info.name, popout, input });
    s.emit(); return input;
  }
  return { s, session: s as RemoteSession, detach, commands };
}
test("production store validates hidden sessions on navigation, restore and duplicate open", async (t) => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, envDir: false,
    define: { "import.meta.env.VITE_RETE_TABS": '"1"' }, appType: "custom",
    ssr: { noExternal: /^@xterm\// },
    server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "hidden-session-dependencies", enforce: "pre",
      resolveId(id, importer) {
        if (id === "virtual:rete-module-routes") return "\0hidden-routes";
        if (id === "./api" && importer?.includes("/src/lib/")) return "\0hidden-api";
        if (importer?.endsWith("/src/lib/actions.ts") && ["./session", "../modules/runtime"].includes(id)) return "\0hidden-network";
        if (id.startsWith("@xterm/")) return "\0hidden-xterm";
      },
      load(id) {
        if (id === "\0hidden-routes") return 'export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [];';
        if (id === "\0hidden-api") return 'export const api = { kind: "web" }, toProblem = e => { throw e };';
        if (id === "\0hidden-network") return 'export class RemoteSession { constructor(){ throw Error("duplicate") } } export const loadModuleEntry = null;';
        if (id === "\0hidden-xterm") return "export const Terminal = null, FitAddon = null, Unicode11Addon = null;";
      },
    }],
  });
  t.after(() => vite.close());
  const { store } = await vite.ssrLoadModule("/src/lib/store.ts") as typeof import("../src/lib/store");
  const { openSession } = await vite.ssrLoadModule("/src/lib/actions.ts") as typeof import("../src/lib/actions");
  store.configureServers({ server } as AppInfo);
  t.beforeEach(() => {
    for (const session of store.get().sessions) {
      Object.assign(session, { state: "closed", sid: null });
      store.remove(session.id);
    }
    assert.equal(store.get().sessions.length, 0);
    assert.equal(store.get().parkedTabs.length, 0);
  });
  await t.test("blocked reuse cannot focus, dispose, replace or remove the parked object", async () => {
    const { session } = desktop();
    store.add(session); store.parkTab(session);
    const before = store.get();
    for (const change of [
      { sid: 8 }, { sid: null }, { hostKey: "cd".repeat(32) }, { closedReason: { kind: "kicked" } },
      { viewOnlyLocked: true }, { viewOnlyPending: true }, { state: "closed" },
    ] satisfies Partial<RemoteSession>[]) {
      Object.assign(session, identity, { viewOnlyLocked: null, viewOnlyPending: false }, change);
      store.setView(session.id);
      store.restoreTab(session);
      await openSession(session.code, quality);
      assert.equal(store.get(), before);
      assert.deepEqual(before.parkedTabs, [session]);
    }
    Object.assign(session, identity);
    await openSession(session.code, quality);
    assert.equal(store.get().view, session.id);
    assert.equal(store.get().parkedTabs.length, 0);
  });
  await t.test("supplied access is rechecked at both store entry points", () => {
    const { session } = desktop();
    const access = { access: "allowed", expiresAt: Date.now() + 60_000 };
    store.add(session); store.parkTab(session, access);
    access.access = "revoked";
    store.setView(session.id);
    assert.deepEqual(store.get().parkedTabs, [session]);
    access.access = "allowed";
    access.expiresAt = Date.now();
    store.restoreTab(session);
    assert.deepEqual(store.get().parkedTabs, [session]);
    for (const change of [{ access: "revoked" }, { expiresAt: Date.now() }, { scope: { sessionId: "other" } }]) {
      Object.assign(access, { access: "allowed", expiresAt: Date.now() + 60_000, scope: undefined });
      store.restoreTab(session);
      assert.equal(store.get().parkedTabs.length, 0);
      Object.assign(access, change);
      store.setView(session.id);
      assert.equal(store.get().view, "home");
      assert.deepEqual(store.get().parkedTabs, [session]);
    }
    Object.assign(access, { scope: undefined });
    store.restoreTab(session);
    store.setView(session.id);
    assert.equal(store.get().view, session.id);
  });
  for (const next of [{ access: "revoked" }, { access: "allowed", expiresAt: 0 }])
    await t.test(`repark before foreground denies ${JSON.stringify(next)}`, () => {
      const { session } = desktop();
      store.add(session); store.parkTab(session, { access: "allowed" });
      store.restoreTab(session);
      assert.equal(store.get().parkedTabs.length, 0);
      store.parkTab(session, next);
      store.setView(session.id);
      assert.equal(store.get().view, "home");
      assert.deepEqual(store.get().parkedTabs, [session]);
    });
  for (const hook of ["visible", "background"]) {
    await t.test("grid rechecks restored access after " + hook, () => {
      const { s, session } = desktop();
      const access = { access: "allowed" };
      store.add(session);
      store.parkTab(session, access);
      store.restoreTab(session);
      let visible = false;
      const foreground = s.setForeground.bind(s);
      s.setVisible = (next: boolean) => {
        visible = next;
        if (next && store.get().view === "grid" && hook === "visible") access.access = "revoked";
      };
      s.setForeground = (next: boolean) => {
        foreground(next);
        if (visible && !next && hook === "background") access.access = "revoked";
      };
      store.setView("grid");
      assert.equal(visible, false);
      assert.deepEqual(store.get().parkedTabs, [session]);
      assert.equal(s.tabHidden, true);
      store.restoreTab(session);
      assert.deepEqual(store.get().parkedTabs, [session]);
      access.access = "allowed";
      store.setView(session.id);
      assert.equal(store.get().view, session.id);
    });
  }
  await t.test("live terminal transport cannot restore an exited or expired shell", async () => {
    const module = await vite.ssrLoadModule("/src/lib/terminal.ts") as typeof import("../src/lib/terminal");
    const terminal: TerminalSession = Object.assign(Object.create(module.TerminalSession.prototype), identity, {
      id: "terminal", kind: "terminal", termState: "open", termError: null, inputRevision: 0,
      term: { blur() {}, paste() { assert.fail("hidden paste"); } }, refit() {}, dispose() {},
    });
    store.add(terminal);
    store.parkTab(terminal);
    terminal.paste("blocked");
    for (const change of [
      { termState: "exited" }, { termState: "failed", termError: { error: "expired", detail: null } },
      { termState: "open", termError: null, sid: null }, { sid: 8 },
    ] satisfies Partial<TerminalSession>[]) {
      Object.assign(terminal, change);
      store.restoreTab(terminal);
      store.setView(terminal.id);
      assert.equal(store.get().view, "home");
      assert.deepEqual(store.get().parkedTabs, [terminal]);
    }
    terminal.sid = 7;
    store.restoreTab(terminal);
    assert.equal(store.get().parkedTabs.length, 0);
  });
  await t.test("queued input is dropped on all surfaces, including across emits and immediate restore", async () => {
    const { s, session, detach, commands } = desktop();
    store.add(session);
    session.setInteractive(true);
    const inputs: RemoteInput[] = [s.input, detach(1), detach(2)];
    for (const input of inputs) {
      assert.equal(input.interactive, true);
      input.enqueue([{ type: "key", code: "KeyA", down: true }, { type: "touch", id: 1, phase: "down", x: 0, y: 0 }], true);
    }
    store.parkTab(session);
    session.setInteractive(true);
    session.sendCombo(["KeyB"]);
    for (const input of inputs) input.sendText("late");
    s.emit();
    assert.ok(inputs.every(input => !input.interactive));
    assert.equal(session.canCaptureKeyboard, false);
    store.restoreTab(session);
    s.emit();
    assert.ok(inputs.every(input => !input.interactive));
    s.canvasHome[2] = null;
    store.setView(session.id);
    assert.deepEqual(inputs.map(input => input.interactive), [false, true, false]);
    session.setInteractive(true);
    await Promise.resolve();
    assert.deepEqual(commands, [{ cmd: "input", sid: 7, events: [{ type: "releaseAll" }] }]);
  });
  await t.test("temporary fit unwinds while preserving actual native zoom", () => {
    const { s, session } = desktop();
    store.add(session);
    session.setInteractive(true);
    s.viewerContext = () => !s.foreground ? null : {
      sid: 7, connection: 1, revision: 0, display: "Screen 0", mode: s.scaleMode, zoom: s.zoom,
      width: 800, height: 600, dpr: 1, sourceWidth: 800, sourceHeight: 600, scale: 100, frameWidth: 800, frameHeight: 600,
    };
    const plan = session.viewerFitPlan();
    assert.ok(plan && session.applyViewerFit(plan));
    store.parkTab(session);
    store.setView(session.id);
    assert.equal(store.get().view, session.id);
    assert.deepEqual([session.scaleMode, session.zoom], ["native", 1.5]);
  });
});
