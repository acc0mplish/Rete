import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";
import { fitSize, viewMaxShort } from "../src/lib/fit.ts";
import {
  applyWindowPlacement, capturePlacement, captureWindowPlacement, monitorLayoutKey, readMonitorLayout,
  resolveMonitorLayout, resolveMonitorSelection, restorePlacement, type MonitorLayout, type WindowPlacement, type WorkArea,
} from "../src/lib/monitor-layout.ts";
import type { DisplayInfo, SessionEvent } from "../src/lib/api.ts";
import type { RemoteSession } from "../src/lib/session.ts";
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

function syntheticPopout() {
  return {
    label: "synthetic-popup",
    win: {
      closed: false,
      screen: { availLeft: 0, availTop: 24, availWidth: 1920, availHeight: 1016 },
      screenX: 100, screenY: 150, outerWidth: 900, outerHeight: 700,
    },
    closed: false,
    onClosed: null as (() => void) | null,
    onReady: null as (() => void) | null,
    close() {
      this.closed = true;
      this.onClosed?.();
    },
  };
}

type SyntheticPopout = ReturnType<typeof syntheticPopout>;

type FixtureSession = Pick<RemoteSession,
  "server" | "code" | "displays" | "state" | "sid" | "allDisplays" | "maxStreams" |
  "scaleMode" | "zoom" | "monitorLayoutWarning" | "saveMonitorLayout" | "restoreMonitorLayout" |
  "resetMonitorLayout" | "popOut" | "dockDisplay"
> & {
  wantName: string | null;
  foreground: boolean;
  layoutRestorePending: boolean;
  layoutRevision: number;
  monitorLayout: MonitorLayout | null;
  opening: Map<string, SyntheticPopout>;
  popouts: Map<string, { name: string; popout: SyntheticPopout; input: { reset(): void } }>;
  wanted(): number[];
  updateView(): void;
  canPopOut(index: number): boolean;
  setShown(displays: DisplayInfo[], current: number, shown: number[]): void;
  onEvent(event: SessionEvent): void;
};

function sessionFixture({
  kind = "web",
  saved,
  realPopOut = false,
  blockPopup = false,
  capture = captureWindowPlacement,
  apply = async () => true,
}: {
  kind?: "web" | "desktop";
  saved?: MonitorLayout;
  realPopOut?: boolean;
  blockPopup?: boolean;
  capture?: typeof captureWindowPlacement;
  apply?: typeof applyWindowPlacement;
} = {}) {
  const server = "relay-a:443";
  const code = "123456";
  const key = monitorLayoutKey(server, code);
  const entries = new Map<string, string>();
  if (saved) entries.set(key, JSON.stringify(saved));
  const localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  const opened: string[] = [];
  const created: SyntheticPopout[] = [];
  const placements: (WindowPlacement | null)[] = [];
  const updated: string[][] = [];
  const noop = () => {};
  const session = runInNewContext(
    viewerFitSessionSource() + `
      RemoteSession.prototype.newCanvas = () => ({ remove() {} });
      RemoteSession.prototype.newInput = () => ({ setMode() {}, reset() {} });
      new RemoteSession({ server, link: { view: () => ({ addCanvas() {}, requestFrameSize() {} }) } }, code, {});
    `,
    {
      server, code, readMonitorLayout, monitorLayoutKey, resolveMonitorLayout, resolveMonitorSelection,
      captureWindowPlacement: capture, applyWindowPlacement: apply, localStorage, api: { kind },
      AudioOutput: class {}, ViewScroll: class {}, ConnectionAttempt: class { invalidate() {} },
      store: { get: () => ({}) }, document: { createElement: () => ({}) },
      loadModuleEntry: async () => ({}), fitSize, viewMaxShort, layoutTiles, placeDisplays, toolbarModuleEnabled: () => true,
      clearTimeout: noop, window: { setTimeout: () => 1 },
      Popout: { open() {
        if (blockPopup) return null;
        const popout = syntheticPopout();
        created.push(popout);
        return popout;
      } },
    },
  ) as FixtureSession;
  const displays: DisplayInfo[] = ["landscape", "portrait", "extra"].map((name, index) => ({
    name, index, primary: index === 0, x: index * 1024, y: 0, width: 1024, height: 768,
  }));
  const attach = (name: string, popout = syntheticPopout()) => {
    session.popouts.set(name, { name, popout, input: { reset: noop } });
    return popout;
  };
  const hello = (listed = displays) => session.onEvent({
    type: "hello", hostname: "synthetic", os: "synthetic", version: "0.0.0",
    platform: "windows", touch: false, actions: [], codecs: [],
    displays: listed, current: 0, shown: [0], maxStreams: session.maxStreams,
  });
  Object.assign(session, {
    mode: "desktop",
    state: "live",
    sid: 1,
    maxStreams: 3,
    displays,
    emit: noop,
    releaseAll: noop,
    layout: noop,
    syncVideo: noop,
    syncVirtualDisplay: noop,
    fitCodec: noop,
    clearQualityConnection: noop,
    stopNative: noop,
    resetVirtualDisplays: noop,
    stopUsbVideo: noop,
    syncAudio: noop,
    syncMic: noop,
    syncGamepads: noop,
    applyCursor: noop,
    setScaleMode(mode: RemoteSession["scaleMode"], zoom = 1) { session.scaleMode = mode; session.zoom = zoom; },
    dropPopout(name: string) {
      const detached = session.popouts.get(name);
      session.popouts.delete(name);
      detached?.popout?.close();
    },
    attachPopout: attach,
    updateView() { updated.push(Array.from(session.wanted(), (i) => session.displays[i].name)); },
  });
  if (!realPopOut) {
    session.popOut = (index, restore?: { placement: WindowPlacement | null }) => {
      if (!session.canPopOut(index)) return false;
      placements.push(restore?.placement ?? null);
      const name = session.displays[index].name;
      opened.push(name);
      attach(name);
      return true;
    };
  }
  if (!saved) {
    Object.assign(session, { wantName: "portrait", allDisplays: true, scaleMode: "native", zoom: 1.5 });
    attach("landscape");
  }
  return { session, displays, opened, created, placements, updated, localStorage, key, attach, hello };
}

test("all view restores the selected popout with its placement while single view keeps it in main", async () => {
  const { session, opened, placements, updated } = sessionFixture();
  session.wantName = "landscape";
  session.maxStreams = 2;
  assert.equal(await session.saveMonitorLayout(), "saved");
  const saved = session.monitorLayout;
  assert.ok(saved);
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
    const { session, displays, attach } = sessionFixture();
    const windows = [{ display: "landscape", placement }, { display: "extra", placement }];
    const remaining = [displays[2], displays[0]];
    assert.deepEqual(resolveMonitorLayout({ ...snapshot, all, windows }, remaining, 3),
      { selected: "landscape", windows: [windows[1]] });
    session.allDisplays = all;
    attach("extra");
    session.setShown(remaining, 0, [0, 1]);
    assert.equal(session.wantName, "landscape");
    assert.deepEqual([...session.popouts.keys()], ["extra"]);
  });
}

function deferredCapture() {
  let finish!: (value: WindowPlacement) => void;
  const capture: typeof captureWindowPlacement = () => new Promise((resolve) => { finish = resolve; });
  return { capture, finish: () => finish(placement) };
}

const saveMutations: Record<string, (fixture: ReturnType<typeof sessionFixture>) => void> = {
  "same-name replacement": ({ attach }) => { attach("landscape"); },
  "closed popup": ({ session }) => { session.popouts.get("landscape")?.popout.close(); },
  "selected display": ({ session }) => { session.wantName = "extra"; },
  "all-displays toggle": ({ session }) => { session.allDisplays = false; },
  "scale mode": ({ session }) => { session.scaleMode = "fit"; },
  "zoom": ({ session }) => { session.zoom = 2; },
  "stream limit": ({ session }) => { session.maxStreams = 2; },
  "display order": ({ displays }) => { displays.reverse(); },
  "display identity": ({ displays }) => { displays[2].name = "renamed"; },
  "primary display flag": ({ displays }) => { displays[0].primary = false; },
  "display size": ({ displays }) => { displays[0].width += 1; },
  "display position": ({ displays }) => { displays[0].x -= 1; },
  "session ID": ({ session }) => { session.sid = 2; },
  "new opening": ({ session }) => { assert.equal(session.popOut(2), true); },
};

for (const [change, mutate] of Object.entries(saveMutations)) {
  test(`save rejects a change during placement capture (${change}) and preserves the previous layout`, async () => {
    const { capture, finish } = deferredCapture();
    const fixture = sessionFixture({ saved: snapshot, realPopOut: true, capture });
    const { session, localStorage, key, attach } = fixture;
    attach("landscape");
    const previous = session.monitorLayout;
    const persisted = localStorage.getItem(key);
    assert.ok(previous);
    assert.ok(persisted);

    const result = session.saveMonitorLayout();
    mutate(fixture);
    finish();

    assert.equal(await result, "failed");
    assert.equal(session.monitorLayout, previous);
    assert.equal(localStorage.getItem(key), persisted);
  });
}

test("save commits one coherent layout when asynchronous placement capture leaves the view unchanged", async () => {
  const { capture, finish } = deferredCapture();
  const { session, attach, localStorage, key } = sessionFixture({ capture, saved: snapshot });
  attach("landscape");
  const result = session.saveMonitorLayout();
  assert.equal(localStorage.getItem(key), JSON.stringify(snapshot));
  finish();
  assert.equal(await result, "saved");
  assert.deepEqual(readMonitorLayout(localStorage, key), {
    ...snapshot, windows: [{ display: "landscape", placement }],
  });
});

const partialRestores = [
  { reason: "missing selection", selected: "removed", detached: "landscape", maxStreams: 3 },
  { reason: "missing popup display", selected: "portrait", detached: "removed", maxStreams: 3 },
  { reason: "stream limit", selected: "portrait", detached: "extra", maxStreams: 2 },
];

for (const { reason, selected, detached, maxStreams } of partialRestores) {
  test(`manual restore preserves a main display and warns about partial restore (${reason})`, () => {
    const windows = [{ display: "landscape", placement }];
    if (detached !== "landscape") windows.push({ display: detached, placement });
    const { session, opened } = sessionFixture({ saved: { ...snapshot, selected, windows } });
    session.maxStreams = maxStreams;
    session.restoreMonitorLayout();
    assert.equal(session.wantName, "portrait");
    assert.equal(session.monitorLayoutWarning, true);
    assert.deepEqual(opened, ["landscape"]);
    assert.equal(session.wanted()[0], 1);
  });
}

test("browser waits for its first valid display list to warn and opens saved popups only on manual restore", () => {
  const { session, displays, opened, hello } = sessionFixture({ saved: snapshot });
  session.foreground = true;
  hello([]);
  assert.equal(session.monitorLayoutWarning, false);
  assert.deepEqual(opened, []);
  hello([displays[0], displays[2]]);
  assert.equal(session.monitorLayoutWarning, true);
  assert.equal(session.wantName, "landscape");
  assert.deepEqual(opened, []);
  session.restoreMonitorLayout();
  assert.deepEqual(opened, ["landscape"]);
  assert.equal(session.wantName, "extra");
  assert.equal(session.monitorLayoutWarning, true);
});

test("desktop preserves its first pending restore across retry and leaves subsequent view changes intact", () => {
  const { session, opened, hello, attach } = sessionFixture({ kind: "desktop", saved: snapshot });
  const disconnect: SessionEvent = { type: "closed", reason: { kind: "notConnected" }, retry: true };
  assert.equal(session.layoutRestorePending, true);
  hello();
  assert.deepEqual(opened, []);
  session.onEvent(disconnect);
  session.sid = 2;
  session.foreground = true;
  hello();
  assert.deepEqual(opened, ["landscape"]);
  assert.equal(session.layoutRestorePending, false);

  session.wantName = "extra";
  session.allDisplays = false;
  session.scaleMode = "fit";
  session.zoom = 1;
  session.dockDisplay(0);
  const currentWindow = attach("portrait");
  session.onEvent(disconnect);
  session.sid = 3;
  hello();
  assert.deepEqual(opened, ["landscape"]);
  assert.equal(session.wantName, "extra");
  assert.equal(session.allDisplays, false);
  assert.equal(session.scaleMode, "fit");
  assert.equal(session.zoom, 1);
  assert.equal(session.popouts.get("portrait")?.popout, currentWindow);
});

const singleWindowLayout = { ...snapshot, windows: [snapshot.windows[0]] };

for (const blockPopup of [false, true]) {
  test(`manual restore replaces a closed retained window before close detection (blocked=${blockPopup})`, () => {
    const { session, attach, created } = sessionFixture({
      saved: singleWindowLayout, realPopOut: true, blockPopup,
    });
    const previous = attach("landscape");
    previous.win.closed = true;
    assert.equal(previous.closed, false);
    session.restoreMonitorLayout();
    assert.equal(session.popouts.has("landscape"), false);
    assert.equal(session.monitorLayoutWarning, blockPopup);
    assert.equal(created.length, blockPopup ? 0 : 1);
    if (blockPopup) return;
    const replacement = created[0];
    assert.equal(session.opening.get("landscape"), replacement);
    replacement.onReady?.();
    assert.equal(session.popouts.get("landscape")?.popout, replacement);
  });
}

test("desktop warns on disconnect without retrying a first automatic popup closed before timer notification", () => {
  const { session, created, hello } = sessionFixture({
    kind: "desktop", saved: singleWindowLayout, realPopOut: true,
  });
  session.foreground = true;
  hello();
  assert.equal(created.length, 1);
  const popup = created[0];
  assert.equal(session.opening.get("landscape"), popup);
  assert.equal(session.monitorLayoutWarning, false);
  popup.win.closed = true;
  assert.equal(popup.closed, false);
  session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry: true });
  assert.equal(session.monitorLayoutWarning, true);
  assert.equal(session.layoutRestorePending, false);
  assert.equal(session.opening.size, 0);

  session.sid = 2;
  hello();
  assert.equal(created.length, 1);
  assert.equal(session.opening.size, 0);
  assert.equal(session.popouts.size, 0);
  assert.equal(session.monitorLayoutWarning, true);
});

test("desktop retries an interrupted first restore once on a live connection with a new sid", () => {
  const { session, created, hello } = sessionFixture({
    kind: "desktop", saved: singleWindowLayout, realPopOut: true,
  });
  const disconnect: SessionEvent = { type: "closed", reason: { kind: "notConnected" }, retry: true };
  session.foreground = true;
  hello();
  const first = created[0];
  assert.equal(session.opening.get("landscape"), first);
  const staleReady = first.onReady;
  assert.ok(staleReady);
  session.onEvent(disconnect);
  assert.equal(first.closed, true);
  assert.equal(session.layoutRestorePending, true);
  session.sid = null;
  hello();
  assert.equal(created.length, 1);
  session.sid = 2;
  hello([]);
  assert.equal(created.length, 1);
  hello();
  assert.equal(created.length, 2);
  const replacement = created[1];
  staleReady();
  assert.equal(session.opening.get("landscape"), replacement);
  assert.equal(session.popouts.has("landscape"), false);
  replacement.onReady?.();
  assert.equal(session.popouts.get("landscape")?.popout, replacement);
  assert.equal(session.layoutRestorePending, false);

  session.dockDisplay(0);
  session.onEvent(disconnect);
  session.sid = 3;
  hello();
  assert.equal(created.length, 2);
  assert.equal(session.popouts.size, 0);
});

for (const missingMain of [true, false]) {
  test(`desktop retries the saved extra popup after interrupted auto restore (${missingMain ? "missing main" : "two streams"})`, async () => {
    const { session, displays, created, hello } = sessionFixture({
      kind: "desktop", realPopOut: true,
      saved: { ...snapshot, selected: "landscape", all: !missingMain, windows: [{ display: "extra", placement }] },
    });
    session.foreground = true;
    if (!missingMain) session.maxStreams = 2;
    hello();
    assert.equal(session.wantName, "landscape");
    assert.equal(created.length, 1);
    assert.equal(session.opening.get("extra"), created[0]);
    assert.ok(created[0].onReady);
    session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry: true });
    assert.equal(created[0].closed, true);
    session.sid = 2;
    hello(missingMain
      ? displays.slice(1).map((display, index) => ({ ...display, index, primary: index === 0 }))
      : displays);
    assert.equal(created.length, 2);
    const replacement = created[1];
    assert.equal(session.opening.get("extra"), replacement);
    replacement.onReady?.();
    await Promise.resolve();
    const main = missingMain ? "portrait" : "landscape";
    assert.equal(session.wantName, main);
    assert.equal(session.popouts.get("extra")?.popout, replacement);
    assert.deepEqual(Array.from(session.wanted(), (i) => session.displays[i].name), [main, "extra"]);
    assert.equal(session.monitorLayoutWarning, missingMain);
  });
}

test("single-view retry keeps B in main when A disappears and saved popout C becomes primary", () => {
  const { session, displays, created, hello } = sessionFixture({
    kind: "desktop", realPopOut: true,
    saved: { ...snapshot, selected: "A", all: false, windows: [{ display: "C", placement }] },
  });
  const [a, b, c] = displays.map((display, index) => ({ ...display, name: ["A", "B", "C"][index] }));
  session.foreground = true;
  hello([a, b, c]);
  assert.equal(created.length, 1);
  assert.equal(session.opening.get("C"), created[0]);
  session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry: true });
  session.sid = 2;
  hello([{ ...c, index: 0, primary: true }, { ...b, index: 1 }]);
  assert.equal(created.length, 2);
  assert.equal(session.opening.get("C"), created[1]);
  assert.ok(created[1].onReady);
  created[1].onReady();
  assert.equal(session.allDisplays, false);
  assert.equal(session.wantName, "B");
  assert.equal(session.popouts.get("C")?.popout, created[1]);
  assert.deepEqual(Array.from(session.wanted(), (i) => session.displays[i].name), ["B", "C"]);
  assert.equal(session.monitorLayoutWarning, true);
});

test("desktop warns and never opens a third window after both automatic attempts are interrupted", () => {
  const { session, created, hello } = sessionFixture({
    kind: "desktop", saved: singleWindowLayout, realPopOut: true,
  });
  const disconnect: SessionEvent = { type: "closed", reason: { kind: "notConnected" }, retry: true };
  session.foreground = true;
  hello();
  assert.equal(created.length, 1);
  assert.equal(session.opening.get("landscape"), created[0]);
  session.onEvent(disconnect);
  assert.equal(created[0].closed, true);
  session.sid = 2;
  hello();
  assert.equal(created.length, 2);
  assert.equal(session.opening.get("landscape"), created[1]);
  assert.equal(session.monitorLayoutWarning, false);
  session.onEvent(disconnect);
  assert.equal(created[1].closed, true);
  assert.equal(session.layoutRestorePending, false);
  assert.equal(session.monitorLayoutWarning, true);
  session.sid = 3;
  hello();
  assert.equal(created.length, 2);
  assert.equal(session.opening.size, 0);
  assert.equal(session.popouts.size, 0);
  assert.equal(session.monitorLayoutWarning, true);
});

test("initial desktop popup ready during an empty list closes and warns before main recovers", () => {
  const { session, displays, created, hello } = sessionFixture({
    kind: "desktop", saved: singleWindowLayout, realPopOut: true,
  });
  session.foreground = true;
  hello();
  assert.equal(created.length, 1);
  const popup = created[0];
  session.setShown([], 0, []);
  assert.equal(session.opening.get("landscape"), popup);
  assert.equal(popup.closed, false);
  assert.equal(session.monitorLayoutWarning, false);
  assert.ok(popup.onReady);
  popup.onReady();
  assert.equal(popup.closed, true);
  assert.equal(session.opening.size, 0);
  assert.equal(session.popouts.size, 0);
  assert.equal(session.monitorLayoutWarning, true);
  session.setShown([{ ...displays[2], index: 0, primary: true }], 0, [0]);
  assert.equal(session.wantName, "extra");
  assert.deepEqual(Array.from(session.wanted()), [0]);
  assert.equal(created.length, 1);
});

for (const action of ["restore", "popOut"]) {
  test(`desktop does not replay an interrupted manual ${action} on retry`, () => {
    const { session, created, hello } = sessionFixture({
      kind: "desktop", saved: singleWindowLayout, realPopOut: true,
    });
    session.foreground = true;
    hello();
    created[0].onReady?.();
    assert.equal(session.popouts.get("landscape")?.popout, created[0]);
    session.dockDisplay(0);
    if (action === "restore") session.restoreMonitorLayout();
    else assert.equal(session.popOut(0), true);
    assert.equal(session.opening.get("landscape"), created[1]);
    session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry: true });
    assert.equal(created[1].closed, true);
    assert.equal(session.layoutRestorePending, false);
    session.sid = 2;
    hello();
    assert.equal(created.length, 2);
    assert.equal(session.opening.size, 0);
    assert.equal(session.popouts.size, 0);
  });
}

for (const restoring of [true, false]) {
  test(`setShown detects a pending ${restoring ? "saved" : "manual"} popup closed before timer notification`, () => {
    const { session, displays, created } = sessionFixture({
      realPopOut: true,
      saved: { ...snapshot, windows: [{ display: "extra", placement }] },
    });
    if (restoring) session.restoreMonitorLayout();
    else assert.equal(session.popOut(2), true);

    const popup = created[0];
    assert.ok(popup.onReady);
    assert.equal(session.opening.get("extra"), popup);
    assert.equal(session.monitorLayoutWarning, false);
    popup.win.closed = true;
    assert.equal(popup.closed, false);
    session.setShown(displays, 0, [0]);
    assert.equal(session.opening.has("extra"), false);
    assert.equal(session.monitorLayoutWarning, restoring);
  });
}

test("removing a display closes its opening popup and stale ready cannot replace a newer opening", () => {
  const { session, displays, created } = sessionFixture({ realPopOut: true });
  assert.equal(session.popOut(2), true);
  const first = created[0];
  const ready = first.onReady;
  assert.ok(ready);
  session.setShown([], 0, []);
  assert.equal(first.closed, false);
  assert.equal(session.opening.get("extra"), first);
  assert.equal(session.monitorLayoutWarning, false);
  session.setShown(displays.slice(0, 2), 0, [0]);
  assert.equal(first.closed, true);
  assert.equal(session.opening.has("extra"), false);
  assert.equal(session.monitorLayoutWarning, true);

  session.setShown(displays, 0, [0]);
  assert.equal(session.popOut(2), true);
  const replacement = created[1];
  ready();
  assert.equal(session.opening.get("extra"), replacement);
  assert.equal(session.popouts.has("extra"), false);
  replacement.onReady?.();
  assert.equal(session.opening.has("extra"), false);
  assert.equal(session.popouts.get("extra")?.popout, replacement);
});

test("stream-limit shrink keeps A in main and C detached when B closes before notification", () => {
  const { session, displays, attach } = sessionFixture({ saved: snapshot });
  const listed = displays.map((display, index) => ({ ...display, name: ["A", "B", "C"][index] }));
  session.displays = listed;
  session.wantName = "A";
  session.allDisplays = false;
  const b = attach("B");
  const c = attach("C");
  assert.equal(session.maxStreams, 3);
  assert.deepEqual(Array.from(session.wanted()), [0, 1, 2]);

  b.win.closed = true;
  assert.equal(b.closed, false);
  session.maxStreams = 2;
  session.setShown(listed, 0, [0]);

  assert.equal(session.popouts.has("B"), false);
  assert.equal(session.popouts.get("C")?.popout, c);
  assert.equal(c.closed, false);
  assert.deepEqual(Array.from(session.wanted()), [0, 2]);
});

test("stream-limit shrink reserves the main stream and keeps ready windows before opening windows", () => {
  const { session, displays, created } = sessionFixture({ realPopOut: true });
  const readyWindow = session.popouts.get("landscape")?.popout;
  assert.ok(readyWindow);
  assert.equal(session.popOut(2), true);
  session.maxStreams = 2;
  session.setShown(displays, 0, [0]);
  assert.equal(created[0].closed, true);
  assert.equal(session.opening.size, 0);
  assert.equal(session.popouts.get("landscape")?.popout, readyWindow);
  assert.equal(readyWindow.closed, false);
  assert.equal(session.monitorLayoutWarning, true);
  assert.deepEqual(Array.from(session.wanted()), [1, 0]);

  session.maxStreams = 1;
  session.setShown(displays, 0, [0]);
  assert.equal(readyWindow.closed, true);
  assert.equal(session.popouts.size, 0);
  assert.deepEqual(Array.from(session.wanted()), [1]);
});

for (const retry of [false, true]) {
  test(`connection close invalidates captures and opening popups (retry=${retry})`, async () => {
    const { capture, finish } = deferredCapture();
    const { session, created, localStorage, key, attach, hello } = sessionFixture({
      saved: snapshot, realPopOut: true, capture,
    });
    attach("landscape");
    const result = session.saveMonitorLayout();
    assert.equal(session.popOut(2), true);
    const first = created[0];
    const ready = first.onReady;
    assert.ok(ready);
    const revision = session.layoutRevision;
    session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry });
    assert.ok(session.layoutRevision > revision);
    assert.equal(first.closed, true);
    assert.equal(session.opening.size, 0);

    // Reuse the numeric ID to make connection invalidation observable independently of the ID.
    session.sid = 1;
    hello();
    assert.equal(session.popOut(2), true);
    ready();
    assert.equal(session.opening.get("extra"), created[1]);
    assert.equal(session.popouts.has("extra"), false);
    finish();
    assert.equal(await result, "failed");
    assert.equal(localStorage.getItem(key), JSON.stringify(snapshot));
  });
}

const placementInvalidations: Record<string, (fixture: ReturnType<typeof sessionFixture>) => void> = {
  "session ID changes": ({ session }) => { session.sid = 2; },
  "session stops being live": ({ session }) => { session.state = "reconnecting"; },
  "window is replaced": ({ attach }) => { attach("landscape"); },
  "window is closed": ({ session }) => { session.popouts.get("landscape")?.popout.close(); },
  "connection retries with the same ID": ({ session, hello }) => {
    session.onEvent({ type: "closed", reason: { kind: "notConnected" }, retry: true });
    session.sid = 1;
    hello();
  },
};

for (const [change, invalidate] of Object.entries(placementInvalidations)) {
  test(`deferred window placement is cancelled when ${change}`, async () => {
    let resume!: () => void;
    let applied = 0;
    const apply: typeof applyWindowPlacement = async (_target, _placement, _desktop, active) => {
      await new Promise<void>((resolve) => { resume = resolve; });
      if (!active()) return false;
      applied++;
      return true;
    };
    const fixture = sessionFixture({ apply, saved: { ...snapshot, windows: snapshot.windows.slice(0, 1) } });
    const { session, attach } = fixture;
    attach("landscape");
    session.restoreMonitorLayout();
    assert.equal(session.monitorLayoutWarning, false);
    assert.ok(resume);
    invalidate(fixture);
    resume();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied, 0);
    assert.equal(session.monitorLayoutWarning, false);
  });
}
