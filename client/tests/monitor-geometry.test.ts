import assert from "node:assert/strict";
import { test } from "node:test";
import { applyWindowPlacement, captureWindowPlacement, type WindowPlacement } from "../src/lib/monitor-layout.ts";

const primary = { availLeft: 0, availTop: 24, availWidth: 1920, availHeight: 1016 };
const secondary = { availLeft: -1200, availTop: -300, availWidth: 1200, availHeight: 900 };
const placement: WindowPlacement = {
  screen: "web:-1200,-300", offsetX: 100, offsetY: 80, width: 600, height: 400,
};

type ScreenGeometry = Partial<typeof primary>;
type WindowGeometry = Partial<Record<"screenX" | "screenY" | "outerWidth" | "outerHeight", number>>;

function browserFixture(
  screen: ScreenGeometry = primary,
  bounds: WindowGeometry = { screenX: 60, screenY: 84, outerWidth: 600, outerHeight: 400 },
  screens: readonly ScreenGeometry[] = [screen],
) {
  const calls: [method: "moveTo" | "resizeTo", first: number, second: number][] = [];
  const browser = {
    screen,
    ...bounds,
    navigator: { permissions: { query: async () => ({ state: "granted" }) } },
    getScreenDetails: async () => ({ screens }),
    moveTo(x: number, y: number) {
      calls.push(["moveTo", x, y]);
      this.screenX = x;
      this.screenY = y;
    },
    resizeTo(width: number, height: number) {
      calls.push(["resizeTo", width, height]);
      this.outerWidth = width;
      this.outerHeight = height;
    },
  };
  return { calls, target: { label: "synthetic-popout", win: browser as unknown as Window } };
}

const invalidScreens: [description: string, screen: ScreenGeometry][] = [
  ["NaN origin", { ...primary, availLeft: NaN }],
  ["infinite origin", { ...primary, availTop: Infinity }],
  ["missing origin", { availTop: 24, availWidth: 1920, availHeight: 1016 }],
  ["NaN width", { ...primary, availWidth: NaN }],
  ["infinite height", { ...primary, availHeight: Infinity }],
  ["missing width", { availLeft: 0, availTop: 24, availHeight: 1016 }],
  ["zero width", { ...primary, availWidth: 0 }],
  ["negative height", { ...primary, availHeight: -1 }],
];

test("invalid browser work areas cannot be captured or used to move a popup", async () => {
  for (const [description, screen] of invalidScreens) {
    const { target, calls } = browserFixture(screen);
    assert.equal(await captureWindowPlacement(target, false), null, description);
    assert.equal(await applyWindowPlacement(target, placement, false, () => true), false, description);
    assert.deepEqual(calls, [], description);
  }
});

test("invalid popup coordinates and sizes prevent capture and movement", async () => {
  const bounds = { screenX: 60, screenY: 84, outerWidth: 600, outerHeight: 400 };
  const invalidBounds: [description: string, geometry: WindowGeometry][] = [
    ["NaN x", { ...bounds, screenX: NaN }],
    ["infinite y", { ...bounds, screenY: -Infinity }],
    ["missing x", { screenY: 84, outerWidth: 600, outerHeight: 400 }],
    ["NaN width", { ...bounds, outerWidth: NaN }],
    ["infinite height", { ...bounds, outerHeight: Infinity }],
    ["missing height", { screenX: 60, screenY: 84, outerWidth: 600 }],
    ["zero width", { ...bounds, outerWidth: 0 }],
    ["negative height", { ...bounds, outerHeight: -1 }],
  ];
  for (const [description, geometry] of invalidBounds) {
    const { target, calls } = browserFixture(primary, geometry);
    assert.equal(await captureWindowPlacement(target, false), null, description);
    assert.equal(await applyWindowPlacement(target, placement, false, () => true), false, description);
    assert.deepEqual(calls, [], description);
  }
});

test("malformed saved placements cannot move or resize a popup", async () => {
  const { target, calls } = browserFixture();
  for (const invalid of [
    { ...placement, offsetX: NaN },
    { ...placement, offsetY: Infinity },
    { ...placement, width: Infinity },
    { ...placement, height: 0 },
  ]) {
    assert.equal(await applyWindowPlacement(target, invalid, false, () => true), false);
    assert.deepEqual(calls, []);
  }
});

test("approved screen details skip malformed candidates and restore to a valid negative origin", async () => {
  const screens = [{ ...secondary, availWidth: NaN }, secondary, { ...primary, availTop: Infinity }];
  const { target, calls } = browserFixture(primary, undefined, screens);

  assert.equal(await applyWindowPlacement(target, placement, false, () => true), true);
  assert.deepEqual(calls, [["moveTo", -1100, -220], ["resizeTo", 600, 400]]);
});

test("a malformed matching screen falls back to the current work area", async () => {
  const { target, calls } = browserFixture(primary, undefined, [{ ...secondary, availHeight: Infinity }]);

  assert.equal(await applyWindowPlacement(target, placement, false, () => true), true);
  assert.deepEqual(calls, [["moveTo", 660, 332], ["resizeTo", 600, 400]]);
});

test("capture preserves offsets relative to a negative work area origin", async () => {
  const { target } = browserFixture(secondary, {
    screenX: -1100, screenY: -220, outerWidth: 600, outerHeight: 400,
  });
  assert.deepEqual(await captureWindowPlacement(target, false), placement);
});
