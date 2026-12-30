import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createLocalToolPreferences } from "../src/lib/local-tool-preferences.ts";
import { createBrowserHistory, HISTORY_KEY } from "../src/lib/session-history-storage.ts";
import { createTestServer } from "./vite-test-cache.ts";

const row = { timestamp: 100, type: "terminal", status: "ended", durationSeconds: 1 } as const;

async function windows(waitForA?: Promise<void>) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  let queue = Promise.resolve();
  function open(wait?: Promise<void>) {
    const history = createBrowserHistory(() => storage, () => true, () => {}, () => () => {},
      (key, run) => {
        assert.equal(key, HISTORY_KEY);
        const enqueue = () => queue = queue.then(run);
        return wait ? wait.then(enqueue) : enqueue();
      }, () => 1000);
    history.refresh();
    return history;
  }
  const b = open();
  await b.setEnabled(true);
  const generation = b.captureGeneration()!;
  for (const timestamp of [100, 200, 300]) await b.append({ ...row, timestamp }, generation);
  const a = open(waitForA);
  const c = open();
  return {
    a, b, c, values, storage, flush: () => queue,
    async renew() {
      await b.setEnabled(false);
      await b.setEnabled(true);
      await b.append(row, b.captureGeneration()!);
    },
  };
}

for (const action of ["remove", "clear"]) {
  test(`three windows: delayed ${action} reports both intervening row deletions`, async () => {
    const gate = Promise.withResolvers<void>();
    const { a, b, c, values } = await windows(gate.promise);
    const stale = a.getSnapshot().entries;
    const pending = action === "clear" ? a.clear() : a.remove(stale[2]);
    await b.remove(b.getSnapshot().entries[0]);
    c.refresh();
    const peer = c.remove(c.getSnapshot().entries[0]);
    gate.resolve();
    await Promise.all([peer, pending]);
    assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [row], error: false, deleteConflict: true });
    assert.deepEqual(JSON.parse(values.get(HISTORY_KEY)!), [row]);
    assert.deepEqual(a.getSnapshot().entries, c.getSnapshot().entries);
    a.refresh();
    assert.equal(a.getSnapshot().deleteConflict, true);
    await a.remove(a.getSnapshot().entries[0]);
    assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
  });

  test(`direct ${action} before any OFF/ON events cannot erase a fresh identical row`, async () => {
    const { a, renew, values } = await windows();
    const stale = a.getSnapshot().entries;
    await renew();
    const before = new Map(values);
    await (action === "clear" ? a.clear() : a.remove(stale[2]));
    assert.deepEqual(values, before);
    assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [row], error: false, deleteConflict: true });
    await (action === "clear" ? a.clear() : a.remove(a.getSnapshot().entries[0]));
    assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
  });
}

test("unbound copies cannot acquire the current generation, same-generation handles survive refresh", async () => {
  const { a, values } = await windows();
  const entries = a.getSnapshot().entries;
  const before = new Map(values);
  await a.remove({ ...entries[0] });
  assert.equal(a.getSnapshot().deleteConflict, true);
  await a.clear([...entries]);
  assert.deepEqual(values, before);
  await a.remove(entries[0]);
  assert.deepEqual(a.getSnapshot().entries, entries.slice(1));
  const remaining = a.getSnapshot().entries;
  a.refresh();
  await a.clear(remaining);
  assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
});

test("deletion while a peer has disabled recording cannot re-enable it", async () => {
  const { a, b, values } = await windows();
  await b.setEnabled(false);
  const before = new Map(values);
  await a.clear();
  assert.deepEqual(values, before);
  assert.deepEqual(a.getSnapshot(), { enabled: false, entries: [], error: false, deleteConflict: true });
});

test("a stale clear refreshes after tool OFF/ON without pruning the new generation", async () => {
  const { storage, a, values, flush } = await windows();
  const peer = createLocalToolPreferences(storage, false);
  assert.ok(peer.set("ui.history", true));
  a.refresh();
  assert.ok(peer.set("ui.history", false));
  assert.ok(peer.set("ui.history", true));
  storage.setItem(HISTORY_KEY, JSON.stringify([null, row]));
  const before = new Map(values);
  await a.clear();
  await flush();
  assert.deepEqual(values, before);
  assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [row], error: false, deleteConflict: true });
});

// Render the real panel with synchronous hooks so the old button closures remain callable.
test("LocalHistory buttons keep the rendered generation even after a newer snapshot is published", async () => {
  const mocks: Record<string, string> = {
    "./history-fixture-hooks": `export const useId = () => "id", useState = value => [value, () => {}],
      useEffect = () => {}, useSyncExternalStore = (_, get) => get();`,
    "../lib/i18n": 'export const useLang = () => "en";',
    "../lib/store": "export const store = {};",
    "../modules/local-tools": "export const localToolAvailable = () => true, useLocalToolEnabled = () => true;",
    "../lib/session-history-storage": `export const refreshHistoryOnStorage = () => {};
      let current;
      export function select(history) { current = history; }
      export const createBrowserHistory = () => new Proxy({}, {get: (_, key) => current?.[key]});`,
    "./HistoryDevice": `export const HistoryDevice = () => null, canUseHistoryDevices = () => false,
      historyDeviceName = () => "", useHistoryDevices = () => ({ matches: new Map() });`,
  };
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, envFile: false,
    plugins: [{
      name: "history-panel-fixture", enforce: "pre",
      resolveId(source, importer) {
        if (importer?.endsWith("/LocalHistory.tsx") && Object.hasOwn(mocks, source)) return "\0fixture:" + source;
      },
      load(id) { if (id.startsWith("\0fixture:")) return mocks[id.slice(9)]; },
      transform(code, id) {
        if (!id.endsWith("/LocalHistory.tsx")) return;
        // Keep the panel hooks out of Vite's bare React SSR externalization.
        return code.replace(/from\s+["']react["']/, 'from "./history-fixture-hooks"')
          + '\nexport { select } from "../lib/session-history-storage";';
      },
    }, react()],
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const view = await vite.ssrLoadModule("/src/components/LocalHistory.tsx");
    function render() {
      const buttons = new Map<string, () => void>();
      function visit(node: any) {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node?.props) return;
        if (node.type === "button" && !node.props.disabled) buttons.set(node.props.children, node.props.onClick);
        visit(node.props.children);
      }
      visit(view.default().type());
      return buttons;
    }
    for (const label of ["Delete", "Delete all"]) {
      const { a, renew, values, flush } = await windows();
      const calls: unknown[] = [];
      view.select({
        ...a,
        remove(...args: Parameters<typeof a.remove>) { calls.push("remove", ...args); return a.remove(...args); },
        clear(...args: Parameters<typeof a.clear>) { calls.push("clear", ...args); return a.clear(...args); },
      });
      const rendered = a.getSnapshot().entries;
      const old = render();
      await renew();
      a.refresh();
      const before = new Map(values);
      assert.equal(a.getSnapshot().deleteConflict, undefined);
      old.get(label)!();
      await flush();
      assert.equal(calls.length, 2);
      assert.equal(calls[0], label === "Delete" ? "remove" : "clear");
      assert.equal(calls[1], label === "Delete" ? rendered.at(-1) : rendered);
      assert.deepEqual(values, before);
      assert.equal(a.getSnapshot().deleteConflict, true);
      render().get(label)!();
      await flush();
      assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
    }
  } finally {
    await vite.close();
  }
});
