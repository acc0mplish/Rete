import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import {
  maxWorkspaceTabs, restoreWorkspaceLayout, saveWorkspaceLayout,
} from "../src/lib/workspace-layout-storage.ts";

const key = "rete.ui.workspace-layout.v1";

test("home and empty grids offer only restore, while populated grids can save", async (t) => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react(), {
      name: "workspace-layout-language",
      enforce: "pre",
      resolveId(id) {
        if (id === "../lib/i18n") return "\0workspace-language";
      },
      load(id) {
        if (id === "\0workspace-language") return 'export const useLang = () => "en";';
      },
    }],
  });
  t.after(() => vite.close());
  const { default: WorkspaceLayout } = await vite.ssrLoadModule("/src/components/WorkspaceLayout.tsx");
  for (const props of [{ home: true }, { tabCount: 0, defaultColumns: 1 }]) {
    const html = renderToStaticMarkup(createElement(WorkspaceLayout, props));
    assert.match(html, /<summary>Workspace layout preview<\/summary>/);
    assert.match(html, /Restore saved preview/);
    assert.equal(html.match(/<button\b/g)?.length, 1);
    assert.doesNotMatch(html, /Save current layout|<select|<figure/);
  }
  const grid = renderToStaticMarkup(createElement(WorkspaceLayout, { tabCount: 2, defaultColumns: 2 }));
  assert.match(grid, /Save current layout/);
  assert.match(grid, /2 tabs · 2 columns/);
});

function fakeStorage() {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (name: string) => entries.get(name) ?? null,
    setItem: (name: string, value: string) => { entries.set(name, value); },
  };
}

test("explicit save persists only anonymous layout and explicit restore reads it", () => {
  const storage = fakeStorage();
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "missing" });
  const layout = {
    columns: 3,
    tabCount: 5,
    session: { id: "session-id", server: "example.invalid", code: "pairing-code" },
    deviceKey: "device-key",
    approval: "approval-token",
  };
  assert.equal(saveWorkspaceLayout(layout, storage), true);
  assert.deepEqual([...storage.entries], [[key, '{"version":1,"columns":3,"tabCount":5}']]);

  const reopened = fakeStorage();
  reopened.setItem(key, storage.getItem(key)!);
  assert.deepEqual(restoreWorkspaceLayout(reopened), {
    status: "restored",
    layout: { columns: 3, tabCount: 5 },
  });
  assert.deepEqual(reopened.entries, storage.entries);
});

test("invalid saves leave the last valid layout intact", () => {
  const storage = fakeStorage();
  const previous = { columns: 4, tabCount: maxWorkspaceTabs };
  assert.equal(saveWorkspaceLayout(previous, storage), true);
  for (const layout of [
    { columns: 0, tabCount: 0 },
    { columns: 5, tabCount: 0 },
    { columns: 1.5, tabCount: 3 },
    { columns: 1, tabCount: -1 },
    { columns: 2, tabCount: 3.5 },
    { columns: 4, tabCount: maxWorkspaceTabs + 1 },
    { columns: 4, tabCount: Infinity },
  ]) {
    assert.equal(saveWorkspaceLayout(layout, storage), false);
  }
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout: previous });
});

test("corrupt, unsupported, oversized, and non-anonymous snapshots are rejected", () => {
  const storage = fakeStorage();
  for (const raw of [
    "{",
    "null",
    "[]",
    '{"version":2,"columns":2,"tabCount":3}',
    '{"version":1,"columns":"2","tabCount":3}',
    '{"version":1,"columns":2}',
    '{"version":1,"columns":2,"tabCount":-1}',
    '{"version":1,"columns":5,"tabCount":3}',
    JSON.stringify({ version: 1, columns: 2, tabCount: maxWorkspaceTabs + 1 }),
    '{"version":1,"columns":2,"tabCount":3,"deviceKey":"example"}',
    ' '.repeat(300) + '{"version":1,"columns":2,"tabCount":3}',
  ]) {
    storage.setItem(key, raw);
    assert.deepEqual(restoreWorkspaceLayout(storage), { status: "invalid" });
    assert.equal(storage.getItem(key), raw);
  }
});

test("empty arrangements are distinct from missing storage", () => {
  const storage = fakeStorage();
  const layout = { columns: 1, tabCount: 0 };
  assert.equal(saveWorkspaceLayout(layout, storage), true);
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout });
});

test("blocked storage reports failures without throwing", () => {
  const storage = {
    getItem() { throw new Error("read blocked"); },
    setItem() { throw new Error("write blocked"); },
  };
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "unavailable" });
  assert.equal(saveWorkspaceLayout({ columns: 1, tabCount: 2 }, storage), false);
});
