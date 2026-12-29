import assert from "node:assert/strict";
import { test } from "node:test";
import { guardMinimapKeyDown, minimapAxis, minimapKey, minimapPointer, viewportRange } from "../src/lib/minimap.ts";

test("minimap isolates keydown while retaining session browser guards", () => {
  function press(key: string, overrides: Partial<Parameters<typeof guardMinimapKeyDown>[0]> = {}) {
    let stopped = false;
    let prevented = false;
    const allowPan = guardMinimapKeyDown({
      key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
      keyCode: 0, nativeEvent: { isComposing: false }, defaultPrevented: false,
      stopPropagation() { stopped = true; },
      preventDefault() { prevented = true; },
      ...overrides,
    });
    assert.ok(stopped, key);
    return { prevented, allowPan };
  }
  const blocked = { prevented: true, allowPan: false };
  const ignored = { prevented: false, allowPan: false };
  assert.deepEqual(press("F5"), blocked);
  for (const key of ["r", "p", "f", "g", "j", "u"]) {
    assert.deepEqual(press(key, { ctrlKey: true }), blocked);
    assert.deepEqual(press(key.toUpperCase(), { metaKey: true, shiftKey: true }), blocked);
  }
  assert.deepEqual(press("F5", { keyCode: 229 }), ignored);
  assert.deepEqual(press("r", { ctrlKey: true, nativeEvent: { isComposing: true } }), ignored);
  assert.deepEqual(press("Tab", { shiftKey: true }), ignored);
  assert.deepEqual(press("ArrowLeft", { altKey: true }), ignored);
  assert.deepEqual(press("ArrowLeft"), { prevented: false, allowPan: true });
});

test("viewport uses the live scroll offset and clamps overscroll", () => {
  const axis = minimapAxis(300, 400, 1600)!;
  assert.deepEqual(viewportRange(axis), { start: 0.1875, size: 0.25 });
  assert.equal(viewportRange(minimapAxis(-30, 400, 1600)!).start, 0);
  assert.equal(viewportRange(minimapAxis(1300, 400, 1600)!).start, 0.75);
});

test("pointer centers the viewport and clamps drag past both map edges", () => {
  const axis = minimapAxis(300, 400, 1600)!;
  assert.equal(minimapPointer(axis, 60, 120), 600);
  assert.equal(minimapPointer(axis, -15, 120), 0);
  assert.equal(minimapPointer(axis, 150, 120), 1200);
  assert.equal(minimapPointer(axis, 60, 0), 300);
  assert.equal(minimapPointer(axis, NaN, 120), 300);
});

test("an axis that fits fills the map and has no scroll travel", () => {
  const axis = minimapAxis(30, 400, 320)!;
  assert.deepEqual(viewportRange(axis), { start: 0, size: 1 });
  assert.equal(minimapPointer(axis, 100, 100), 0);
  assert.equal(minimapAxis(0, 0, 320), null);
  assert.equal(minimapAxis(0, 400, NaN), null);
});

test("keyboard pans by a quarter viewport and clamps to corners", () => {
  const x = minimapAxis(200, 400, 1600)!;
  const y = minimapAxis(15, 240, 720)!;
  assert.deepEqual(minimapKey(x, y, "ArrowRight"), { left: 300, top: 15 });
  assert.deepEqual(minimapKey(x, y, "ArrowLeft"), { left: 100, top: 15 });
  assert.deepEqual(minimapKey(x, y, "ArrowUp"), { left: 200, top: 0 });
  assert.deepEqual(minimapKey(x, y, "ArrowDown"), { left: 200, top: 75 });
  assert.deepEqual(minimapKey(x, y, "Home"), { left: 0, top: 0 });
  assert.deepEqual(minimapKey(x, y, "End"), { left: 1200, top: 480 });
  assert.equal(minimapKey(x, y, "Tab"), null);
});
