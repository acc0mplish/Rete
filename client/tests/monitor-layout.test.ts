import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import {
  applyWindowPlacement, capturePlacement, captureWindowPlacement, monitorLayoutKey, readMonitorLayout,
  resolveMonitorLayout, resolveMonitorSelection, restorePlacement, type MonitorLayout, type WorkArea,
} from "../src/lib/monitor-layout.ts";
import { hitTest, layoutTiles, placeDisplays } from "../src/lib/screens.ts";

const landscape: WorkArea = { id: "landscape", area: { x: 0, y: 24, w: 1920, h: 1016 }, scale: 1 };
const portrait: WorkArea = { id: "portrait", area: { x: -1440, y: -360, w: 1440, h: 2500 }, scale: 1.5 };
const placement = capturePlacement({ x: -1320, y: -150, w: 930, h: 1240 }, portrait, { x: 0, y: 0, w: 900, h: 1200 });

const snapshot: MonitorLayout = {
  selected: "portrait", all: true, mode: "native", zoom: 1.5,
  windows: [{ display: "landscape", placement }, { display: "removed", placement }],
};

test("layout is scoped by relay and device code and bad snapshots are ignored", () => {
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null };
  const key = monitorLayoutKey("relay-a:443", "123 456");
  saved.set(key, JSON.stringify(snapshot));
  assert.deepEqual(readMonitorLayout(storage, monitorLayoutKey("relay-a:443", "123456")), snapshot);
  assert.equal(readMonitorLayout(storage, monitorLayoutKey("relay-b:443", "123456")), null);
  assert.equal(readMonitorLayout(storage, monitorLayoutKey("relay-a:443", "123457")), null);
  saved.set(key, JSON.stringify({ ...snapshot, windows: [{ display: "landscape", placement: { ...placement, height: -1 } }] }));
  assert.equal(readMonitorLayout(storage, key), null);
  saved.delete(key);
  assert.equal(readMonitorLayout(storage, key), null);
});

test("selection follows display identity and keeps one stream in the main window", () => {
  const displays = [{ name: "landscape", primary: true }, { name: "portrait" }];
  assert.deepEqual(resolveMonitorLayout(snapshot, displays, 2), {
    selected: "portrait", windows: [{ display: "landscape", placement }],
  });
  assert.deepEqual(resolveMonitorLayout(snapshot, displays, 1), { selected: "portrait", windows: [] });
  assert.deepEqual(resolveMonitorLayout(snapshot, displays.slice(0, 1), 4), { selected: "landscape", windows: [] });
  assert.deepEqual(resolveMonitorLayout(snapshot, [], 4), { selected: null, windows: [] });
});

test("mixed-DPI portrait placement round-trips and rescales using the target DPI", () => {
  assert.deepEqual(restorePlacement(placement, [landscape, portrait], landscape, { w: 30, h: 40 }),
    { x: -1320, y: -150, w: 900, h: 1200 });
  const newScale = { ...portrait, scale: 2 };
  assert.deepEqual(restorePlacement(placement, [landscape, newScale], landscape), {
    x: -1280, y: -80, w: 1200, h: 1600,
  });
});

test("removed local screen centers and limits the outer rectangle to the visible work area", () => {
  const chrome = { w: 16, h: 40 };
  assert.deepEqual(restorePlacement({ ...placement, width: 2600, height: 1800 }, [landscape], landscape, chrome),
    { x: 0, y: 24, w: 1904, h: 976 });
  assert.deepEqual(restorePlacement(placement, [landscape], landscape), { x: 660, y: 132, w: 600, h: 800 });
});

test("restored landscape and portrait tiles hit the same normalized coordinates at mixed DPI", () => {
  const displays = [{ x: -1080, y: 0, width: 1080, height: 1920 }, { x: 0, y: 0, width: 1920, height: 1080 }];
  const { tiles } = layoutTiles(placeDisplays(displays), null, snapshot.zoom);
  const rects = tiles.map((tile) => ({
    left: tile.x / portrait.scale, top: tile.y / portrait.scale,
    width: tile.w / portrait.scale, height: tile.h / portrait.scale,
  }));
  for (const [index, rect] of rects.entries()) {
    const hit = hitTest(rects, rect.left + rect.width / 4, rect.top + rect.height / 2);
    assert.equal(hit?.index, index);
    assert.ok(hit && Math.abs(hit.x - 0.25) < 1e-9 && Math.abs(hit.y - 0.5) < 1e-9);
  }
});

test("native layout placement permissions are scoped to the local main window", () => {
  const capability = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
  assert.deepEqual(capability.windows, ["main"]);
  assert.deepEqual(capability.webviews ?? [], []);
  assert.equal(capability.local ?? true, true);
  assert.equal(capability.remote, undefined);
  assert.ok(capability.permissions.includes("core:window:allow-set-position"));
  assert.ok(capability.permissions.includes("core:window:allow-set-size"));
});

test("browser adapter places a popup on the available screen and guards against a stale restore", async () => {
  const browser = {
    screen: { availLeft: 0, availTop: 24, availWidth: 1920, availHeight: 1016 },
    screenX: 100, screenY: 150, outerWidth: 900, outerHeight: 700,
    moveTo(x: number, y: number) { this.screenX = x; this.screenY = y; },
    resizeTo(w: number, h: number) { this.outerWidth = w; this.outerHeight = h; },
  };
  const target = { label: "popout-test", win: browser as unknown as Window };
  assert.deepEqual(await captureWindowPlacement(target, false), {
    screen: "web:0,24", offsetX: 100, offsetY: 126, width: 900, height: 700,
  });
  assert.equal(await applyWindowPlacement(target, placement, false, () => false), false);
  assert.equal(browser.screenX, 100);
  assert.equal(await applyWindowPlacement(target, placement, false, () => true), true);
  assert.deepEqual([browser.screenX, browser.screenY, browser.outerWidth, browser.outerHeight], [660, 132, 600, 800]);
});

function sessionFixture() {
  const source = readFileSync(new URL("../src/lib/session.ts", import.meta.url), "utf8")
    .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "");
  const entries = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  const opened: string[] = [];
  const placements: unknown[] = [];
  const updated: string[][] = [];
  const session = runInNewContext(
    stripTypeScriptTypes(source).replace(/\bexport\s+/g, "") + "\nObject.create(RemoteSession.prototype);",
    { readMonitorLayout, monitorLayoutKey, resolveMonitorLayout, resolveMonitorSelection, captureWindowPlacement, localStorage, api: { kind: "web" } },
  );
  const displays = [{ name: "landscape", primary: true }, { name: "portrait" }, { name: "extra" }];
  Object.assign(session, {
    server: "relay-a:443",
    code: "123456",
    mode: "desktop",
    state: "live",
    maxStreams: 3,
    displays,
    currentDisplay: 0,
    wantName: "portrait",
    allDisplays: true,
    scaleMode: "native",
    zoom: 1.5,
    layoutRevision: 0,
    opening: new Map(),
    popouts: new Map([["landscape", { name: "landscape", popout: {
      win: { screen: { availLeft: 0, availTop: 24, availWidth: 1920, availHeight: 1016 },
        screenX: 100, screenY: 150, outerWidth: 900, outerHeight: 700 },
    } }]]),
    emit() {},
    releaseAll() {},
    layout() {},
    canvases: [],
    canvasHome: [],
    sentLayouts: [],
    newCanvas() { return { remove() {} }; },
    view: { addCanvas() {} },
    syncVideo() {},
    setScaleMode(mode: string, zoom = 1) { this.scaleMode = mode; this.zoom = zoom; },
    dropPopout(name: string) { this.popouts.delete(name); },
    popOut(index: number, restore: { placement: unknown }) {
      if (!this.canPopOut(index)) return false;
      placements.push(restore.placement);
      const name = this.displays[index].name;
      opened.push(name);
      this.popouts.set(name, {});
      return true;
    },
    updateView() { updated.push(Array.from(this.wanted(), (i: number) => this.displays[i].name)); },
  });
  return { session, displays, opened, placements, updated, localStorage };
}

test("all view restores the selected popout with its placement while single view keeps it in main", async () => {
  const { session, opened, placements, updated } = sessionFixture();
  session.wantName = "landscape";
  session.maxStreams = 2;
  assert.equal(await session.saveMonitorLayout(), "saved");
  const saved = session.monitorLayout;
  assert.ok(saved.windows[0].placement);
  session.popouts.clear();
  session.allDisplays = false;
  session.restoreMonitorLayout();
  assert.deepEqual(opened, ["landscape"]);
  assert.deepEqual(placements, [saved.windows[0].placement]);
  assert.deepEqual(updated.at(-1), ["landscape", "portrait"]);
  session.monitorLayout = { ...saved, all: false };
  session.restoreMonitorLayout();
  assert.equal(session.popouts.size, 0);
  assert.deepEqual(updated.at(-1), ["landscape"]);
});

test("session restores saved display, zoom and popouts through its view path, then resets locally", async () => {
  const { session, displays, opened, updated, localStorage } = sessionFixture();
  assert.equal(await session.saveMonitorLayout(), "saved");
  const key = monitorLayoutKey(session.server, session.code);
  const stored = readMonitorLayout(localStorage, key);
  assert.equal(stored?.selected, "portrait");
  session.monitorLayout = stored;
  session.displays = [displays[2], displays[0], displays[1]];
  session.wantName = "extra";
  session.allDisplays = false;
  session.scaleMode = "fit";
  session.zoom = 1;
  session.popouts.clear();
  session.restoreMonitorLayout();
  assert.deepEqual(opened, ["landscape"]);
  assert.deepEqual(updated.at(-1), ["portrait", "extra", "landscape"]);
  assert.equal(session.zoom, 1.5);
  assert.equal(session.resetMonitorLayout(), true);
  assert.deepEqual(updated.at(-1), ["landscape"]);
  assert.equal(session.popouts.size, 0);
  assert.equal(session.zoom, 1);
  assert.equal(readMonitorLayout(localStorage, key), null);
});

for (const all of [false, true]) {
  test(`reconnect prefers remaining main display over detached primary (all=${all})`, () => {
    const { session, displays, opened, updated } = sessionFixture();
    session.popouts.clear();
    session.monitorLayout = { ...snapshot, all };
    session.layoutRestorePending = session.foreground = true;
    session.sid = 1;
    session.setShown([displays[0], displays[2]], 0, [0]);
    assert.equal(session.wantName, "extra");
    assert.deepEqual(opened, ["landscape"]);
    assert.deepEqual(updated.at(-1), ["extra", "landscape"]);
  });

  test(`live removal keeps detached primary and reclaims it only when alone (all=${all})`, () => {
    const { session, displays } = sessionFixture();
    session.allDisplays = all;
    session.setShown([displays[0], displays[2]], 0, [0]);
    assert.equal(session.wantName, "extra");
    assert.deepEqual(Array.from(session.wanted()), [1, 0]);
    assert.ok(session.popouts.has("landscape"));
    session.setShown([displays[0]], 0, [0]);
    assert.equal(session.wantName, "landscape");
    assert.equal(session.popouts.size, 0);
    assert.deepEqual(Array.from(session.wanted()), [0]);
  });

  test(`all remaining displays detached reserves primary for main (all=${all})`, () => {
    const { session, displays } = sessionFixture();
    const windows = [{ display: "landscape", placement }, { display: "extra", placement }];
    const remaining = [displays[2], displays[0]];
    assert.deepEqual(resolveMonitorLayout({ ...snapshot, all, windows }, remaining, 3),
      { selected: "landscape", windows: [windows[1]] });
    session.allDisplays = all;
    session.popouts.set("extra", {});
    session.setShown(remaining, 0, [0, 1]);
    assert.equal(session.wantName, "landscape");
    assert.deepEqual([...session.popouts.keys()], ["extra"]);
  });
}
