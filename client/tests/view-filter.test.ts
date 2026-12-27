import assert from "node:assert/strict";
import { test } from "node:test";
import type { RemoteSession, SessionState } from "../src/lib/session.ts";
import { lensCrop, setViewOptions, subscribeViewOptions, viewBlock, viewOptions } from "../src/lib/view-filter.ts";
import type { ViewOptions } from "../src/lib/view-filter.ts";
import { attachLens } from "../src/lib/view-lens.ts";

function session() {
  const listeners = new Set<() => void>();
  let metal = false;
  const s = {
    state: "live",
    mode: "desktop",
    nativeAvailable: false,
    settings: { codec: "h264" },
    encoder: null,
    screen: {
      querySelector(selector: string) {
        assert.equal(selector, ":scope > .remote-canvas.metal-ready");
        return metal ? {} : null;
      },
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RemoteSession;
  return {
    s,
    listeners,
    setMetal(value: boolean) { metal = value; },
    changeState(state: SessionState) {
      s.state = state;
      for (const listener of listeners) listener();
    },
  };
}

test("options are isolated by session, immutable and stable until a valid change", () => {
  const { s } = session();
  const { s: other } = session();
  const defaults = viewOptions(s);
  const next = { filter: "contrast", lens: 2 } satisfies ViewOptions;
  setViewOptions(s, next);
  const snapshot = viewOptions(s);
  assert.deepEqual(snapshot, next);
  assert.notEqual(snapshot, next);
  assert.ok(Object.isFrozen(snapshot));
  assert.equal(viewOptions(other), defaults);

  setViewOptions(s, { ...next });
  setViewOptions(s, { filter: "invalid", lens: 2 } as unknown as ViewOptions);
  setViewOptions(s, { filter: "off", lens: 1 } as unknown as ViewOptions);
  assert.equal(viewOptions(s), snapshot);
});

test("duplicate registrations unsubscribe independently and do not receive no-op changes", () => {
  const { s } = session();
  const seen: ViewOptions[] = [];
  const listener = () => { seen.push(viewOptions(s)); };
  const first = subscribeViewOptions(s, listener);
  const second = subscribeViewOptions(s, listener);
  setViewOptions(s, { filter: "off", lens: 0 });
  setViewOptions(s, { filter: "off", lens: 3 });
  first();
  first();
  setViewOptions(s, { filter: "red-green", lens: 2 });
  second();
  setViewOptions(s, { filter: "blue-yellow", lens: 0 });
  assert.deepEqual(seen, [
    { filter: "off", lens: 3 },
    { filter: "off", lens: 3 },
    { filter: "red-green", lens: 2 },
  ]);
});

test("options reset on disconnect and reconnect and release the session subscription", () => {
  const { s, listeners, changeState } = session();
  const defaults = viewOptions(s);
  const next = { filter: "contrast", lens: 3 } satisfies ViewOptions;
  let changed = 0;
  const unsubscribe = subscribeViewOptions(s, () => { changed++; });
  for (const state of ["closed", "waiting", "reconnecting"] as const) {
    setViewOptions(s, next);
    assert.equal(listeners.size, 1);
    changeState(state);
    assert.equal(viewOptions(s), defaults);
    assert.equal(listeners.size, 0);
    setViewOptions(s, next);
    assert.equal(viewOptions(s), defaults);
    changeState("live");
    assert.equal(viewOptions(s), defaults);
  }
  setViewOptions(s, next);
  setViewOptions(s, defaults);
  assert.equal(listeners.size, 0);
  assert.equal(changed, 8);
  unsubscribe();
});

test("only live desktop sessions without true color or native rendering are eligible", () => {
  const { s, setMetal, changeState } = session();
  assert.equal(viewBlock(s), null);
  s.settings.codec = "av1High";
  assert.equal(viewBlock(s), "color");
  s.settings.codec = "h264";
  s.encoder = { codec: "av1High" } as NonNullable<RemoteSession["encoder"]>;
  assert.equal(viewBlock(s), "color");
  s.encoder = null;
  s.nativeAvailable = true;
  assert.equal(viewBlock(s), "native");
  s.nativeAvailable = false;
  setMetal(true);
  assert.equal(viewBlock(s), "native");
  s.mode = "viewOnly";
  assert.equal(viewBlock(s), "inactive");
  s.mode = "desktop";
  changeState("reconnecting");
  assert.equal(viewBlock(s), "inactive");
});

function lensSession(getContext: () => unknown) {
  const { s, listeners } = session();
  const rect = { left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 };
  const source = {
    localName: "canvas", parentElement: s.screen,
    classList: { contains: (name: string) => name === "remote-canvas" },
    getBoundingClientRect: () => rect,
  };
  let frame: (() => void) | undefined;
  const win = Object.assign(new EventTarget(), {
    getComputedStyle: () => ({ visibility: "visible", opacity: "1" }),
    requestAnimationFrame(callback: () => void) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; },
  });
  const lenses: (EventTarget & { parentNode: Element | null })[] = [];
  const doc = Object.assign(new EventTarget(), {
    defaultView: win,
    documentElement: { clientWidth: 400, clientHeight: 300 },
    elementFromPoint: () => source,
    createElement() {
      const lens = Object.assign(new EventTarget(), {
        style: {}, setAttribute() {}, getContext,
        parentNode: null, parentElement: null,
        remove() { this.parentNode = this.parentElement = null; },
      });
      lenses.push(lens);
      return lens;
    },
  });
  Object.assign(s.screen, {
    ownerDocument: doc, isConnected: true, getBoundingClientRect: () => rect,
    appendChild(lens: HTMLCanvasElement) {
      Object.assign(lens, { parentNode: s.screen, parentElement: s.screen });
    },
  });
  setViewOptions(s, { filter: "contrast", lens: 2 });
  return {
    s, listeners, lenses,
    move() {
      doc.dispatchEvent(Object.assign(new Event("pointermove"), { isPrimary: true, clientX: 80, clientY: 90 }));
    },
    takeFrame() {
      const draw = frame;
      frame = undefined;
      return draw;
    },
  };
}

test("unavailable or throwing lens context disables both options without attaching", () => {
  for (const getContext of [() => null, () => { throw new Error("context unavailable"); }]) {
    const { s, listeners, move, takeFrame } = lensSession(getContext);
    const stop = attachLens(s, 2);
    assert.deepEqual(viewOptions(s), { filter: "off", lens: 0 });
    assert.equal(listeners.size, 0);
    move();
    assert.equal(takeFrame(), undefined);
    stop();
  }
});

test("only the current lens can reset options and a failed draw releases the visible lens", () => {
  let draws = 0;
  const { s, listeners, lenses, move, takeFrame } = lensSession(() => ({
    clearRect() {},
    drawImage() { if (++draws > 1) throw new Error("draw failed"); },
  }));
  const oldStop = attachLens(s, 2);
  move();
  const stale = takeFrame();
  assert.ok(stale);
  const stop = attachLens(s, 2);
  oldStop();
  stale();
  lenses[0].dispatchEvent(new Event("contextlost"));
  assert.equal(draws, 0);
  assert.deepEqual(viewOptions(s), { filter: "contrast", lens: 2 });
  move();
  const first = takeFrame();
  assert.ok(first);
  first();
  assert.equal(lenses[1].parentNode, s.screen);
  const next = takeFrame();
  assert.ok(next);
  next();
  assert.equal(draws, 2);
  assert.equal(lenses[1].parentNode, null);
  assert.deepEqual(viewOptions(s), { filter: "off", lens: 0 });
  assert.equal(listeners.size, 0);
  move();
  assert.equal(takeFrame(), undefined);
  stop();
});

test("crop centers in CSS pixels and clamps within the canvas", () => {
  assert.deepEqual(lensCrop(300, 200, 100, 120, 2), { x: 64, y: 84, size: 72 });
  assert.deepEqual(lensCrop(300, 200, 100, 120, 3), { x: 76, y: 96, size: 48 });
  assert.deepEqual(lensCrop(300, 200, 0, 199, 2), { x: 0, y: 128, size: 72 });
  assert.deepEqual(lensCrop(20, 100, 19, 5, 3), { x: 0, y: 0, size: 20 });
  assert.deepEqual(lensCrop(100, 20, 99, 19, 2), { x: 80, y: 0, size: 20 });
});

test("crop rejects non-finite, empty and out-of-canvas coordinates", () => {
  assert.equal(lensCrop(Infinity, 200, 0, 0, 2), null);
  assert.equal(lensCrop(300, 200, 0, NaN, 2), null);
  assert.equal(lensCrop(0, 200, 0, 0, 2), null);
  assert.equal(lensCrop(300, -1, 0, 0, 2), null);
  assert.equal(lensCrop(300, 200, -1, 0, 2), null);
  assert.equal(lensCrop(300, 200, 300, 0, 2), null);
  assert.equal(lensCrop(300, 200, 0, 200, 3), null);
});
