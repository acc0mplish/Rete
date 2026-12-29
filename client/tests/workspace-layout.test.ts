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
    assert.match(html, /<summary>Workspace layout<\/summary>/);
    assert.match(html, /Restore saved layout/);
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
  const extraField = { columns: 2, tabCount: 3, unexpected: true };
  for (const layout of [
    { ...extraField, order: [3, 1, 2] },
    { columns: 2, tabCount: 3, order: [3, 1, 2], session: { id: "session-id" } },
    { columns: 2, tabCount: 3, order: [3, 1, 2], deviceKey: "device-key" },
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

test("v2 saves and restores the exact anonymous permutation using the existing key", () => {
  const storage = fakeStorage();
  const layout = { columns: 2, tabCount: 3, order: [3, 1, 2] as const };
  assert.equal(saveWorkspaceLayout(layout, storage), true);
  assert.deepEqual([...storage.entries], [[key, '{"version":2,"columns":2,"tabCount":3,"order":[3,1,2]}']]);
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout });

  for (const order of [[], Array.from({ length: maxWorkspaceTabs }, (_, i) => maxWorkspaceTabs - i)]) {
    const boundary = { columns: 4, tabCount: order.length, order };
    assert.equal(saveWorkspaceLayout(boundary, storage), true);
    assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout: boundary });
  }
  assert.equal(saveWorkspaceLayout({ columns: 2, tabCount: 3 }, storage), true);
  assert.equal(storage.getItem(key), '{"version":1,"columns":2,"tabCount":3}');
});

test("invalid v2 permutations are rejected on save and restore", () => {
  const storage = fakeStorage();
  const previous = { columns: 2, tabCount: 3, order: [3, 1, 2] };
  assert.equal(saveWorkspaceLayout(previous, storage), true);
  for (const order of [
    null, "312", { 0: 3, 1: 1, 2: 2 }, [3, 1], [3, 1, 2, 4], [3, 1, 1],
    [0, 1, 2], [4, 1, 2], [1.5, 1, 2], ["3", 1, 2], [NaN, 1, 2],
    [3, , 2], Array.from({ length: maxWorkspaceTabs + 1 }, (_, i) => i + 1),
  ]) {
    assert.equal(saveWorkspaceLayout({ ...previous, order: order as readonly number[] }, storage), false);
    assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout: previous });

    const raw = JSON.stringify({ version: 2, ...previous, order });
    const reopened = fakeStorage();
    reopened.setItem(key, raw);
    assert.deepEqual(restoreWorkspaceLayout(reopened), { status: "invalid" });
    assert.equal(reopened.getItem(key), raw);
  }
  const extraArrayField = Object.assign([3, 1, 2], { unexpected: true });
  assert.equal(saveWorkspaceLayout({ ...previous, order: extraArrayField }, storage), false);
});

test("snapshot length limits are inclusive and version-specific", () => {
  const storage = fakeStorage();
  for (const [raw, limit] of [
    ['{"version":1,"columns":2,"tabCount":3}', 256],
    ['{"version":2,"columns":2,"tabCount":3,"order":[3,1,2]}', 512],
    ['{"version":3,"columns":2,"tabCount":3,"order":[3,1,2],"selectedSlot":1}', 512],
  ] as const) {
    const atLimit = raw.padEnd(limit);
    storage.setItem(key, atLimit);
    assert.equal(restoreWorkspaceLayout(storage).status, "restored");
    storage.setItem(key, atLimit + " ");
    assert.deepEqual(restoreWorkspaceLayout(storage), { status: "invalid" });
  }
});

test("corrupt, unsupported, oversized, and non-anonymous snapshots are rejected", () => {
  const storage = fakeStorage();
  for (const raw of [
    "{",
    "null",
    "[]",
    '{"version":2,"columns":2,"tabCount":3}',
    '{"version":1,"columns":2,"tabCount":3,"order":[3,1,2]}',
    '{"version":2,"columns":2,"tabCount":3,"order":[3,1,2],"unexpected":true}',
    '{"version":2,"columns":2,"tabCount":3,"order":[3,1,2],"session":{"id":"session-id"}}',
    '{"version":2,"columns":2,"tabCount":3,"order":[3,1,2],"deviceKey":"device-key"}',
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

test("v3 round-trips selected slot identity and empty layouts", () => {
  for (const layout of [
    { columns: 2, tabCount: 3, order: [3, 1, 2], selectedSlot: 1 },
    { columns: 1, tabCount: 0, order: [], selectedSlot: null },
  ]) {
    const storage = fakeStorage();
    assert.equal(saveWorkspaceLayout(layout, storage), true);
    const snapshot = JSON.stringify({ version: 3, ...layout });
    assert.deepEqual([...storage.entries], [[key, snapshot]]);
    const reopened = fakeStorage();
    reopened.setItem(key, snapshot);
    assert.deepEqual(restoreWorkspaceLayout(reopened), { status: "restored", layout });
  }
});

test("v3 rejects invalid selection, missing order, and extra fields", () => {
  const storage = fakeStorage();
  const layout = { columns: 2, tabCount: 3, order: [3, 1, 2], selectedSlot: 1 };
  assert.equal(saveWorkspaceLayout(layout, storage), true);
  for (const invalid of [
    ...[null, 0, 4, 1.5, "1"].map((selectedSlot) => ({ ...layout, selectedSlot })),
    { ...layout, order: undefined },
    { ...layout, extra: true },
    { columns: 1, tabCount: 0, order: [], selectedSlot: 1 },
  ]) {
    assert.equal(saveWorkspaceLayout(invalid as typeof layout, storage), false);
    assert.deepEqual(restoreWorkspaceLayout(storage), { status: "restored", layout });
    const raw = JSON.stringify({ version: 3, ...invalid });
    const reopened = fakeStorage();
    reopened.setItem(key, raw);
    assert.deepEqual(restoreWorkspaceLayout(reopened), { status: "invalid" });
    assert.equal(reopened.getItem(key), raw);
  }
  storage.setItem(key, JSON.stringify({ version: 3, ...layout, selectedSlot: undefined }));
  assert.deepEqual(restoreWorkspaceLayout(storage), { status: "invalid" });
});
