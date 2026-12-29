import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Session } from "../src/lib/store";
import { createTestServer } from "./vite-test-cache.ts";

test("hidden close waits for the session and local release", async (t) => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, envDir: false,
    define: { "import.meta.env.VITE_RETE_TABS": '"1"' }, appType: "custom",
    ssr: { noExternal: /^@xterm\// },
    server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "hidden-close-fixtures", enforce: "pre",
      resolveId(id, importer) {
        if (id.startsWith("@xterm/")) return "\0close-xterm";
        if (id === "./api" && importer?.includes("/src/lib/")) return "\0close-api";
        if (id === "./tab-close" && importer?.endsWith("/src/lib/store.ts")) return "\0close-tabs";
      },
      load(id) {
        if (id === "\0close-xterm") return "export const Terminal = null, FitAddon = null, Unicode11Addon = null;";
        if (id === "\0close-api") return 'export const api = { kind: "web" }, toProblem = e => e;';
        if (id === "\0close-tabs") return "export const tabsEnabled = () => true;";
      },
    }],
  });
  t.after(() => vite.close());
  const { store } = await vite.ssrLoadModule("/src/lib/store.ts") as typeof import("../src/lib/store");
  const { hiddenClosePhase } = await vite.ssrLoadModule("/src/lib/hidden-close.ts") as typeof import("../src/lib/hidden-close");

  function park(id: string) {
    let confirm: (() => void) | undefined;
    let sends = 0, releases = 0;
    const target = {
      id, kind: "terminal", server: "relay.invalid", code: id, hostName: id, hostKey: "ab".repeat(32),
      state: "live", sid: 7, termState: "open", setForeground() {},
      requestHiddenDisconnect(done: () => void) { sends++; confirm = done; return Promise.resolve(); },
      dispose() { releases++; },
    } as unknown as Session;
    store.add(target);
    store.parkTab(target);
    return {
      target, counts: () => [sends, releases],
      closed() { Object.assign(target, { state: "closed", sid: null }); confirm?.(); },
      pending() {
        assert.ok(store.get().sessions.includes(target));
        assert.ok(store.get().parkedTabs.includes(target));
        assert.ok(hiddenClosePhase(target));
        assert.ok(!store.get().recent.some(r => r.code === id));
      },
    };
  }

  await t.test("access revoked by a visibility callback cannot reach foreground", () => {
    const access = { access: "allowed" };
    let foreground = false;
    const target = {
      id: "desktop", kind: "desktop", mode: "desktop", initialMode: "desktop", server: "relay.invalid",
      code: "desktop", state: "live", sid: 1, hostKey: "ab".repeat(32), viewOnly: false,
      displays: [{ index: 0, name: "Main" }], currentDisplay: 0, shown: [0], allDisplays: false,
      scaleMode: "fit", zoom: 1, setVisible() {}, setForeground(value: boolean) { foreground = value; },
      dispose() {},
    } as unknown as Session;
    store.add(target);
    store.parkTab(target, access);
    store.restoreTab(target);
    assert.ok(!store.get().parkedTabs.includes(target));
    Object.assign(target, { setVisible(value: boolean) { if (value) access.access = "revoked"; } });
    store.setView(target.id);
    assert.equal(foreground, false);
    assert.equal(store.get().view, "home");
    assert.ok(store.get().parkedTabs.includes(target));
    Object.assign(target, { state: "closed", sid: null });
    store.remove(target.id);
    assert.ok(!store.get().sessions.includes(target));
  });

  await t.test("terminal disconnect requires a non-retry closed event and releases exactly once", async () => {
    const { TerminalSession } = await vite.ssrLoadModule("/src/lib/terminal.ts");
    const commands: unknown[] = [];
    let releases = 0;
    const terminal = Object.assign(Object.create(TerminalSession.prototype), {
      id: "shell", kind: "terminal", server: "relay.invalid", code: "shell", state: "live", sid: 9,
      termState: "open", inputRevision: 0, version: 0, listeners: new Set(), attempt: { invalidate() {} },
      term: { blur() {}, dispose() { releases++; } },
      link: { async command(command: unknown) { commands.push(command); } },
    });
    store.add(terminal);
    store.parkTab(terminal);
    store.remove(terminal.id);
    await Promise.resolve();
    assert.deepEqual(commands, [{ cmd: "disconnect", sid: 9 }]);
    assert.equal(releases, 0);
    assert.ok(store.get().parkedTabs.includes(terminal));
    terminal.onEvent({ type: "closed", reason: { kind: "kicked" }, retry: false });
    assert.equal(releases, 1);
    assert.equal(commands.length, 1);
    assert.ok(!store.get().sessions.includes(terminal));
    const retry = Object.assign(Object.create(TerminalSession.prototype), {
      id: "retry", kind: "terminal", state: "live", sid: 10, term: terminal.term, link: terminal.link,
      attempt: terminal.attempt, listeners: new Set(), scheduleRetry() { this.state = "reconnecting"; },
    });
    store.add(retry);
    store.parkTab(retry);
    store.remove(retry.id);
    await Promise.resolve();
    retry.onEvent({ type: "closed", reason: { kind: "failed" }, retry: true });
    assert.ok(store.get().parkedTabs.includes(retry));
    assert.ok(store.get().sessions.includes(retry));
    assert.equal(releases, 1);
  });

  await t.test("queued send alone cannot remove or restore a tab", async () => {
    const f = park("one");
    store.remove(f.target.id);
    await Promise.resolve();
    store.restoreTab(f.target);
    store.setView(f.target.id);
    assert.equal(store.get().view, "home");
    f.pending();
    assert.deepEqual(f.counts(), [1, 0]);
    f.closed();
    assert.deepEqual(f.counts(), [1, 1]);
    assert.ok(!store.get().sessions.includes(f.target));
    assert.equal(store.get().recent[0].code, "one");
    const next = park("one");
    f.closed();
    assert.ok(store.get().parkedTabs.includes(next.target));
    next.closed();
    store.remove(next.target.id);
    assert.deepEqual(next.counts(), [0, 1]);
  });

  await t.test("failed send, retry, delayed confirmation and delayed disposal", async () => {
    const f = park("two");
    const send = f.target.requestHiddenDisconnect;
    const failed = Promise.withResolvers<void>();
    Object.assign(f.target, { requestHiddenDisconnect: () => failed.promise });
    store.remove(f.target.id);
    f.pending();
    failed.reject(Error("failed"));
    await assert.rejects(failed.promise, /failed/);
    f.pending();
    assert.deepEqual(f.counts(), [0, 0]);
    assert.equal(hiddenClosePhase(f.target), "retry");
    let sent!: () => void, released!: () => void;
    Object.assign(f.target, {
      requestHiddenDisconnect(done: () => void) {
        send.call(f.target, done);
        return new Promise<void>(resolve => { sent = resolve; });
      },
      dispose: () => new Promise<void>(resolve => { released = resolve; }),
    });
    store.remove(f.target.id);
    store.remove(f.target.id);
    assert.deepEqual(f.counts(), [1, 0]);
    f.closed();
    f.pending();
    sent();
    await Promise.resolve();
    f.pending();
    released();
    await Promise.resolve();
    assert.ok(!store.get().sessions.includes(f.target));
  });

  await t.test("cleanup failure keeps confirmed tab available for another cleanup attempt", async () => {
    const f = park("release");
    const dispose = f.target.dispose;
    Object.assign(f.target, { dispose: async () => { throw Error("cleanup"); } });
    store.remove(f.target.id);
    await Promise.resolve();
    f.closed();
    await Promise.resolve();
    f.pending();
    assert.equal(hiddenClosePhase(f.target), "retry");
    Object.assign(f.target, { dispose });
    store.remove(f.target.id);
    assert.deepEqual(f.counts(), [1, 1]);
    assert.ok(!store.get().sessions.includes(f.target));
  });

  await t.test("expired shell still allows explicit close, missing confirmation stays pending", async () => {
    const f = park("three");
    Object.assign(f.target, { termError: { error: "expired" } });
    store.restoreTab(f.target);
    assert.ok(store.get().parkedTabs.includes(f.target));
    store.remove(f.target.id);
    await Promise.resolve();
    Object.assign(f.target, { state: "reconnecting", sid: null });
    f.pending();
    assert.deepEqual(f.counts(), [1, 0]);
    const missing = park("four");
    Object.assign(missing.target, { requestHiddenDisconnect: undefined });
    store.remove(missing.target.id);
    missing.pending();
    assert.deepEqual(missing.counts(), [0, 0]);
  });
});
