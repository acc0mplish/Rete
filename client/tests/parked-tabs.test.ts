import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Session } from "../src/lib/store";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = "/src/lib/store.ts";
const fixtureId = "\0parked-tabs-api";

function fixture(id: string, kind: Session["kind"] = "desktop") {
  const presentation = { visible: false, foreground: false, disposed: 0 };
  const session = {
    id, kind, server: "relay.invalid", code: id, hostName: id, state: "live",
    hostKey: "ab".repeat(32), sid: 7, closedReason: null,
    ...(kind === "desktop" ? {
      mode: "desktop", initialMode: "desktop", viewOnly: false, viewOnlyLocked: null, viewOnlyPending: false,
      displays: [{ index: 0, name: "Main", x: 0, y: 0, width: 1920, height: 1080, primary: true }],
      shown: [0], currentDisplay: 0, allDisplays: false, scaleMode: "fit", zoom: 1,
    } : { termState: "open", termError: null }),
    setVisible(visible: boolean) { presentation.visible = visible; },
    setForeground(foreground: boolean) { presentation.foreground = foreground; },
    dispose() { presentation.disposed += 1; },
  } as Session;
  return { session, presentation };
}

test("parked tabs in the session store", async (t) => {
  const vite = await createTestServer({
    root,
    configFile: false,
    envDir: false,
    define: { "import.meta.env.VITE_RETE_TABS": '"1"' },
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "parked-tabs-fixtures",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "./api" && importer?.includes("/src/lib/")) return fixtureId;
        if (id === "./tab-close" && importer?.endsWith(source)) return "\0parked-tabs-enabled";
      },
      load(id) {
        if (id === fixtureId) return 'export const api = { kind: "web" };';
        if (id === "\0parked-tabs-enabled") return "export const tabsEnabled = () => true;";
      },
    }],
  });
  t.after(() => vite.close());
  const { store, showGrid, tabOrder } = await vite.ssrLoadModule(source) as typeof import("../src/lib/store");

  t.beforeEach(() => {
    for (const session of store.get().sessions) {
      Object.assign(session, { state: "closed", sid: null });
      store.remove(session.id);
    }
    store.setView("home");
  });

  await t.test("parking an active session preserves the connection and restoring leaves selection and focus alone", () => {
    const { session, presentation } = fixture("active");
    store.add(session);
    assert.equal(presentation.foreground, true);
    const { homeFocus, recent } = store.get();

    store.parkTab(session);
    assert.equal(store.get().sessions[0], session);
    assert.deepEqual(store.get().parkedTabs, [session]);
    assert.equal(store.get().view, "home");
    assert.deepEqual(tabOrder(), ["home"]);
    assert.deepEqual(presentation, { visible: false, foreground: false, disposed: 0 });
    assert.equal(store.get().recent, recent);

    store.restoreTab(session);
    assert.deepEqual(tabOrder(), ["home", session.id]);
    assert.equal(store.get().view, "home");
    assert.equal(store.get().homeFocus, homeFocus);
    assert.equal(presentation.foreground, false);
  });

  await t.test("parking an inactive tab preserves selection and explicit session navigation restores it", () => {
    const desktop = fixture("desktop");
    const terminal = fixture("terminal", "terminal");
    store.add(desktop.session);
    store.add(terminal.session);
    store.parkTab(desktop.session);
    assert.equal(store.get().view, terminal.session.id);
    assert.equal(terminal.presentation.foreground, true);

    store.setView(desktop.session.id);
    assert.deepEqual(store.get().parkedTabs, []);
    assert.equal(store.get().view, desktop.session.id);
    assert.equal(desktop.presentation.foreground, true);
  });

  await t.test("parked desktops stay out of grid visibility and the last visible desktop parks to home", () => {
    const first = fixture("first");
    const second = fixture("second");
    const terminal = fixture("terminal", "terminal");
    for (const { session } of [first, second, terminal]) store.add(session);
    assert.equal(showGrid(store.get()), true);
    store.setView("grid");

    store.parkTab(first.session);
    assert.equal(store.get().view, "grid");
    assert.equal(showGrid(store.get()), true);
    assert.equal(first.presentation.visible, false);
    assert.equal(second.presentation.visible, true);

    store.parkTab(second.session);
    assert.equal(store.get().view, "home");
    assert.equal(showGrid(store.get()), false);
    assert.equal(terminal.presentation.foreground, false);
  });

  await t.test("duplicate, missing, and same-ID stale objects cannot change parked state", () => {
    const original = fixture("reused");
    const replacement = fixture(original.session.id);
    store.parkTab(original.session);
    assert.deepEqual(store.get().parkedTabs, []);

    store.add(original.session);
    store.parkTab(original.session);
    store.parkTab(original.session);
    assert.deepEqual(store.get().parkedTabs, [original.session]);
    Object.assign(original.session, { state: "closed", sid: null });
    store.remove(original.session.id);
    assert.deepEqual(store.get().parkedTabs, []);
    assert.equal(original.presentation.disposed, 1);

    store.add(replacement.session);
    store.parkTab(original.session);
    assert.deepEqual(store.get().parkedTabs, []);
    assert.equal(store.get().view, replacement.session.id);
    store.parkTab(replacement.session);
    store.restoreTab(original.session);
    assert.deepEqual(store.get().parkedTabs, [replacement.session]);
  });

  await t.test("drag and keyboard indexing use visible order while parked objects keep relative order", () => {
    const sessions = ["a", "hidden-one", "b", "hidden-two", "c"]
      .map((id) => fixture(id, "terminal").session);
    const [a, hiddenOne, b, hiddenTwo, c] = sessions;
    sessions.forEach(store.add);
    store.parkTab(hiddenOne);
    store.parkTab(hiddenTwo);

    store.move(c.id, 0);
    assert.deepEqual(tabOrder(), ["home", c.id, a.id, b.id]);
    store.move(c.id, 2);
    assert.deepEqual(tabOrder(), ["home", a.id, b.id, c.id]);
    store.move(hiddenOne.id, 0);
    assert.deepEqual(tabOrder(), ["home", a.id, b.id, c.id]);
    assert.deepEqual(store.get().sessions.filter((s) => store.get().parkedTabs.includes(s)), [hiddenOne, hiddenTwo]);

    store.selectTab(3);
    assert.equal(store.get().view, b.id);
    store.cycle(-1);
    assert.equal(store.get().view, a.id);
    store.selectTab(9);
    assert.equal(store.get().view, c.id);
    store.cycle(1);
    assert.equal(store.get().view, "home");
  });

  await t.test("settings return and active removal skip parked tabs", () => {
    const [left, active, hidden] = ["left", "active", "hidden"]
      .map((id) => fixture(id, "terminal").session);
    [left, active, hidden].forEach(store.add);
    store.openSettings();
    store.parkTab(hidden);
    store.closeSettings();
    assert.equal(store.get().view, "home");

    store.setView(active.id);
    store.remove(active.id);
    assert.equal(store.get().view, left.id);
    assert.deepEqual(store.get().parkedTabs, [hidden]);
  });

  await t.test("direct removal of the last visible grid desktop returns home", () => {
    const parked = fixture("parked");
    const visible = fixture("visible");
    const terminal = fixture("terminal", "terminal");
    for (const { session } of [parked, visible, terminal]) store.add(session);
    store.setView("grid");
    store.parkTab(parked.session);

    store.remove(visible.session.id);
    assert.equal(store.get().view, "home");
    assert.deepEqual(store.get().sessions, [parked.session, terminal.session]);
    assert.deepEqual(store.get().parkedTabs, [parked.session]);
    assert.equal(parked.presentation.foreground, false);
    assert.equal(parked.presentation.disposed, 0);
    assert.equal(terminal.presentation.foreground, false);
    assert.equal(visible.presentation.disposed, 1);
  });
});
