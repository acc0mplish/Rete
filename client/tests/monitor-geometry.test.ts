import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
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
  permission: PermissionState = "granted",
) {
  const calls: [method: "moveTo" | "resizeTo", first: number, second: number][] = [];
  let screenDetailsRequests = 0;
  const browser = {
    screen,
    ...bounds,
    navigator: { permissions: { query: async () => ({ state: permission }) } },
    async getScreenDetails() {
      screenDetailsRequests++;
      return { screens };
    },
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
  return {
    calls,
    get screenDetailsRequests() { return screenDetailsRequests; },
    target: { label: "synthetic-popout", win: browser as unknown as Window },
  };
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

test("a removed current and saved browser screen cannot override the approved list", async () => {
  const { target, calls } = browserFixture(secondary, {
    screenX: -1100, screenY: -220, outerWidth: 600, outerHeight: 400,
  }, [primary]);

  assert.equal(await applyWindowPlacement(target, placement, false, () => true), true);
  assert.deepEqual(calls, [["moveTo", 660, 332], ["resizeTo", 600, 400]]);
});

test("browser restore clamps size and offset to the latest work area at the same origin", async () => {
  const { target, calls } = browserFixture(secondary, undefined, [
    { ...secondary, availWidth: 500, availHeight: 450 },
  ]);

  assert.equal(await applyWindowPlacement(target, placement, false, () => true), true);
  assert.deepEqual(calls, [["moveTo", -1200, -250], ["resizeTo", 500, 400]]);
});

test("denied screen details permission preserves the legacy browser fallback", async () => {
  const fixture = browserFixture(primary, undefined, [secondary], "denied");

  assert.equal(await applyWindowPlacement(fixture.target, placement, false, () => true), true);
  assert.equal(fixture.screenDetailsRequests, 0);
  assert.deepEqual(fixture.calls, [["moveTo", 660, 332], ["resizeTo", 600, 400]]);
});

function nativeMonitor(name: string, x: number, y: number, scaleFactor: number) {
  const position = { x, y };
  return { name, position, scaleFactor, workArea: { position, size: { width: 1400, height: 1000 } } };
}

const nativePrimary = nativeMonitor("primary", 0, 0, 1);
const nativeSecondary = nativeMonitor("secondary", -1600, -400, 2);
const nativePlacement = { ...placement, screen: "native:secondary:-1600,-400" };

type NativePosition = { x: number; y: number };
type NativeSize = { width: number; height: number };

interface NativeFixtureOptions {
  afterPosition?: () => void;
  afterSize?: () => void;
  ignorePosition?: boolean;
  ignoreSize?: boolean;
  readPositionAfterSize?: (position: NativePosition) => NativePosition;
  readInnerSizeAfterSize?: (size: NativeSize) => NativeSize;
}

function nativeFixture(
  monitors: ReturnType<typeof nativeMonitor>[],
  current = nativeSecondary,
  options: NativeFixtureOptions = {},
) {
  const calls: [method: "position" | "size", first: number, second: number][] = [];
  let position = { x: current.position.x + 100, y: current.position.y + 80 };
  let innerSize = { width: 600, height: 400 };
  let sizeRequested = false;
  const win = {
    isMinimized: async () => false,
    isMaximized: async () => false,
    isFullscreen: async () => false,
    outerPosition: async () => sizeRequested && options.readPositionAfterSize
      ? options.readPositionAfterSize(position)
      : position,
    outerSize: async () => ({ width: innerSize.width + 20, height: innerSize.height + 40 }),
    innerSize: async () => sizeRequested && options.readInnerSizeAfterSize
      ? options.readInnerSizeAfterSize(innerSize)
      : innerSize,
    async setPosition({ x, y }: NativePosition) {
      calls.push(["position", x, y]);
      if (!options.ignorePosition) position = { x, y };
      options.afterPosition?.();
    },
    async setSize({ width, height }: NativeSize) {
      calls.push(["size", width, height]);
      if (!options.ignoreSize) innerSize = { width, height };
      sizeRequested = true;
      options.afterSize?.();
    },
  };
  const nativeApi = {
    Window: { getByLabel: async () => win },
    PhysicalPosition: class {
      x: number;
      y: number;
      constructor(x: number, y: number) {
        this.x = x;
        this.y = y;
      }
    },
    PhysicalSize: class {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    },
    availableMonitors: async () => monitors,
    currentMonitor: async () => current,
    monitorFromPoint: async () => current,
    primaryMonitor: async () => current,
  };
  const source = readFileSync(new URL("../src/lib/monitor-layout.ts", import.meta.url), "utf8");
  const layout = runInNewContext(
    stripTypeScriptTypes(source).replace(/\bexport\s+/g, "")
      .replace(/import\(["']@tauri-apps\/api\/window["']\)/g, "Promise.resolve(nativeApi)")
      + "\n({ applyWindowPlacement, captureWindowPlacement })",
    { nativeApi },
  ) as { applyWindowPlacement: typeof applyWindowPlacement; captureWindowPlacement: typeof captureWindowPlacement };
  const { target } = browserFixture();
  return {
    calls,
    apply: (saved = nativePlacement, active = () => true) => layout.applyWindowPlacement(target, saved, true, active),
    capture: () => layout.captureWindowPlacement(target, true),
  };
}

test("native restore skips stale monitors and invalid entries when a valid monitor remains", async () => {
  const { apply, calls } = nativeFixture([{ ...nativeSecondary, scaleFactor: NaN }, nativePrimary]);

  assert.equal(await apply(), true);
  assert.deepEqual(calls, [["position", 395, 290], ["size", 600, 400]]);
});

test("native restore uses a valid current monitor when the available list is empty", async () => {
  const { apply, calls } = nativeFixture([]);

  assert.equal(await apply(), true);
  assert.deepEqual(calls, [["position", -1510, -320], ["size", 1200, 800]]);
});

test("native restore rejects a nonempty list containing only invalid monitors", async () => {
  const { apply, calls } = nativeFixture([
    { ...nativePrimary, scaleFactor: 0 },
    nativeMonitor("invalid origin", Infinity, 0, 1),
    { ...nativePrimary, workArea: { ...nativePrimary.workArea, size: { width: 0, height: 1000 } } },
  ], nativePrimary);

  assert.equal(await apply(), false);
  assert.deepEqual(calls, []);
});

test("native capture rejects invalid monitor scale factors", async () => {
  for (const scaleFactor of [0, -1, NaN, Infinity]) {
    const monitor = { ...nativeSecondary, scaleFactor };
    assert.equal(await nativeFixture([monitor], monitor).capture(), null);
  }
});

test("native restore uses the latest work area and scales window chrome across DPI", async () => {
  const latest = {
    ...nativeSecondary,
    workArea: { ...nativeSecondary.workArea, size: { width: 1000, height: 650 } },
  };
  const { apply, calls } = nativeFixture([nativePrimary, latest], nativePrimary);

  assert.equal(await apply(), true);
  assert.deepEqual(calls, [["position", -1600, -400], ["size", 960, 570]]);
});

test("native restore stops before resize when canceled during positioning", async () => {
  let active = true;
  const { apply, calls } = nativeFixture([nativePrimary], nativePrimary, {
    afterPosition: () => { active = false; },
  });

  assert.equal(await apply({ ...nativePlacement, screen: "native:primary:0,0" }, () => active), false);
  assert.deepEqual(calls, [["position", 100, 80]]);
});

const nativeRestoreCalls = [["position", -1420, -240], ["size", 1200, 800]];

test("native restore rejects ignored positioning or sizing commands", async () => {
  for (const options of [{ ignorePosition: true }, { ignoreSize: true }]) {
    const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, options);

    assert.equal(await apply(), false, Object.keys(options)[0]);
    assert.deepEqual(calls, nativeRestoreCalls);
  }
});

test("native restore accepts deviations of 16 physical pixels at 2x scale", async () => {
  const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, {
    readPositionAfterSize: ({ x, y }) => ({ x: x + 16, y: y - 16 }),
    readInnerSizeAfterSize: ({ width, height }) => ({ width: width - 16, height: height + 16 }),
  });

  assert.equal(await apply(), true);
  assert.deepEqual(calls, nativeRestoreCalls);
});

test("native restore rejects a deviation of 17 physical pixels in any field", async () => {
  const cases: [field: string, options: NativeFixtureOptions][] = [
    ["x", { readPositionAfterSize: ({ x, y }) => ({ x: x + 17, y }) }],
    ["y", { readPositionAfterSize: ({ x, y }) => ({ x, y: y - 17 }) }],
    ["width", { readInnerSizeAfterSize: ({ width, height }) => ({ width: width - 17, height }) }],
    ["height", { readInnerSizeAfterSize: ({ width, height }) => ({ width, height: height + 17 }) }],
  ];
  for (const [field, options] of cases) {
    const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, options);

    assert.equal(await apply(), false, field);
    assert.deepEqual(calls, nativeRestoreCalls);
  }
});

test("native restore rejects invalid position and inner size readbacks", async () => {
  const invalidPosition = nativeFixture([nativeSecondary], nativeSecondary, {
    readPositionAfterSize: ({ y }) => ({ x: NaN, y }),
  });
  const invalidSize = nativeFixture([nativeSecondary], nativeSecondary, {
    readInnerSizeAfterSize: ({ height }) => ({ width: 0, height }),
  });

  assert.equal(await invalidPosition.apply(), false);
  assert.deepEqual(invalidPosition.calls, nativeRestoreCalls);
  assert.equal(await invalidSize.apply({ ...nativePlacement, width: 1 }), false);
  assert.deepEqual(invalidSize.calls, [["position", -1400, -240], ["size", 2, 800]]);
});

test("native restore stops before readback when canceled during sizing", async () => {
  let active = true;
  const reads: string[] = [];
  const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, {
    afterSize: () => { active = false; },
    readPositionAfterSize: (position) => {
      reads.push("outerPosition");
      return position;
    },
    readInnerSizeAfterSize: (size) => {
      reads.push("innerSize");
      return size;
    },
  });

  assert.equal(await apply(nativePlacement, () => active), false);
  assert.deepEqual(calls, nativeRestoreCalls);
  assert.deepEqual(reads, []);
});

test("native restore reports failure when canceled during either geometry readback", async () => {
  for (const read of ["readPositionAfterSize", "readInnerSizeAfterSize"] as const) {
    let active = true;
    const cancel = <Geometry>(geometry: Geometry): Geometry => {
      active = false;
      return geometry;
    };
    const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, { [read]: cancel });

    assert.equal(await apply(nativePlacement, () => active), false, read);
    assert.deepEqual(calls, nativeRestoreCalls);
  }
});

test("native restore reports failure when either geometry readback rejects", async () => {
  for (const read of ["readPositionAfterSize", "readInnerSizeAfterSize"] as const) {
    const { apply, calls } = nativeFixture([nativeSecondary], nativeSecondary, {
      [read]: () => { throw new Error(`Synthetic ${read} failure`); },
    });

    assert.equal(await apply(), false, read);
    assert.deepEqual(calls, nativeRestoreCalls);
  }
});
