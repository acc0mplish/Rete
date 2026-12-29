import assert from "node:assert/strict";
import { test } from "node:test";
import { hitTest, layoutTiles, placeDisplays } from "../src/lib/screens.ts";

const d = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

test("显示器按对方桌面上的位置摆，原点挪到左上角；位置对不上（重叠）时排成一排", () => {
  // 副屏在主屏左边、往下错开一点（桌面坐标可以是负的）
  assert.deepEqual(placeDisplays([d(0, 0, 1920, 1080), d(-1280, 200, 1280, 1024)]), [
    { x: 1280, y: 0, w: 1920, h: 1080 },
    { x: 0, y: 200, w: 1280, h: 1024 },
  ]);
  // 上下摆的
  assert.deepEqual(placeDisplays([d(0, 0, 2560, 1440), d(320, -1080, 1920, 1080)]), [
    { x: 0, y: 1080, w: 2560, h: 1440 },
    { x: 320, y: 0, w: 1920, h: 1080 },
  ]);
  // 重叠（例如对方报的坐标和大小不是一种单位）：从左到右一排
  assert.deepEqual(placeDisplays([d(0, 0, 2880, 1800), d(1440, 0, 1920, 1080)]), [
    { x: 0, y: 0, w: 2880, h: 1800 },
    { x: 2880, y: 0, w: 1920, h: 1080 },
  ]);
});

test("摆好的几块整体等比缩放进显示区域，边对齐到整数设备像素、相邻的正好接上", () => {
  const placed = placeDisplays([d(0, 0, 1920, 1080), d(1920, 0, 1920, 1080), d(3840, 0, 1920, 1080)]);
  const { tiles, w, h, scale } = layoutTiles(placed, { w: 2000, h: 1000 });
  assert.equal(scale, 2000 / 5760);
  assert.equal(w, 2000);
  assert.equal(h, Math.round(1080 * scale));
  // 每一块的右边就是下一块的左边：不留缝、不重叠
  assert.equal(tiles[0].x + tiles[0].w, tiles[1].x);
  assert.equal(tiles[1].x + tiles[1].w, tiles[2].x);
  assert.equal(tiles[2].x + tiles[2].w, w);
  for (const t of tiles) assert.ok(Number.isInteger(t.x) && Number.isInteger(t.w));
  // 原始大小：对方的一个像素一个设备像素
  const native = layoutTiles(placed, null);
  assert.deepEqual([native.w, native.h, native.scale], [5760, 1080, 1]);
  assert.deepEqual(native.tiles[1], { x: 1920, y: 0, w: 1920, h: 1080 });
  assert.deepEqual(layoutTiles([], { w: 10, h: 10 }).tiles, []);
});

test("本地放大：整体按倍数放大，每一块的边按放大后的位置取整、相邻的仍然正好接上；有显示区域时不看倍数", () => {
  // 边放大后落在半个像素上（1367 × 2.5 = 3417.5，769 × 2.5 = 1922.5）：左右两块各自取整也不能留缝
  const placed = placeDisplays([d(0, 0, 1367, 769), d(1367, 101, 1921, 1081)]);
  const zoomed = layoutTiles(placed, null, 2.5);
  assert.equal(zoomed.scale, 2.5);
  assert.deepEqual([zoomed.w, zoomed.h], [8220, 2955]);
  assert.deepEqual(zoomed.tiles, [
    { x: 0, y: 0, w: 3418, h: 1923 },
    { x: 3418, y: 253, w: 4802, h: 2702 },
  ]);
  // 1 倍和不给倍数一样
  assert.deepEqual(layoutTiles(placed, null, 1), layoutTiles(placed, null));
  // 有显示区域：按显示区域缩放，不看倍数
  assert.equal(layoutTiles(placed, { w: 1000, h: 1000 }, 3).scale, 1000 / 3288);
});

test("指针落在哪一路画面上：里面就是它，缝里、外面时找最近的一块，坐标夹在 0..1", () => {
  const rects = [
    { left: 0, top: 0, width: 100, height: 100 },
    { left: 100, top: 50, width: 50, height: 50 },
  ];
  assert.deepEqual(hitTest(rects, 50, 50), { index: 0, x: 0.5, y: 0.5 });
  assert.deepEqual(hitTest(rects, 125, 75), { index: 1, x: 0.5, y: 0.5 });
  // 第二块上面的空白：离第二块的上边最近
  assert.deepEqual(hitTest(rects, 145, 10), { index: 1, x: 0.9, y: 0 });
  // 外面：最近的那一块的边上
  assert.deepEqual(hitTest(rects, -20, 120), { index: 0, x: 0, y: 1 });
  assert.equal(hitTest([], 0, 0), null);
});

test("shared edges and corners belong to the tile starting there regardless of stream order", () => {
  const displays = [
    d(-1280, -720, 1280, 720), d(0, -720, 1920, 720),
    d(-1280, 0, 1280, 1080), d(0, 0, 1920, 1080),
  ];
  for (const order of [displays, [...displays].reverse()]) {
    const { tiles } = layoutTiles(placeDisplays(order), null);
    for (const dpr of [1.25, 2]) {
      const rects = tiles.map(({ x, y, w, h }) => ({
        left: x / dpr - 32, top: y / dpr - 16, width: w / dpr, height: h / dpr,
      }));
      const seamX = 1280 / dpr - 32;
      const seamY = 720 / dpr - 16;
      assert.deepEqual(hitTest(rects, seamX, 360 / dpr - 16),
        { index: order.indexOf(displays[1]), x: 0, y: 0.5 });
      assert.deepEqual(hitTest(rects, 640 / dpr - 32, seamY),
        { index: order.indexOf(displays[2]), x: 0.5, y: 0 });
      assert.deepEqual(hitTest(rects, seamX, seamY),
        { index: order.indexOf(displays[3]), x: 0, y: 0 });
    }
  }
});

test("hidden tiles are skipped and positive subpixel tiles keep their size and stream index", () => {
  const hidden = { left: 0, top: 0, width: 0, height: 0 };
  const tiny = { left: 0, top: 0, width: 0.5, height: 0.25 };
  assert.deepEqual(hitTest([hidden, tiny], 0, 0), { index: 1, x: 0, y: 0 });
  assert.deepEqual(hitTest([hidden, tiny], 0.25, 0.125), { index: 1, x: 0.5, y: 0.5 });
  assert.deepEqual(hitTest([hidden, tiny], -1, 1), { index: 1, x: 0, y: 1 });
});

test("hit testing rejects non-finite coordinates and invalid rectangles", () => {
  const rect = { left: 0, top: 0, width: 10, height: 10 };
  const invalid = [
    { ...rect, width: 0 }, { ...rect, height: 0 },
    { ...rect, width: -1 }, { ...rect, height: -1 },
    { ...rect, left: NaN }, { ...rect, top: Infinity },
    { ...rect, width: Infinity }, { ...rect, height: NaN },
  ];
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.equal(hitTest([rect], value, 0), null);
    assert.equal(hitTest([rect], 0, value), null);
  }
  for (const tile of invalid) assert.equal(hitTest([tile], 0, 0), null);
  assert.equal(hitTest(invalid, 0, 0), null);
  const max = Number.MAX_VALUE;
  assert.equal(hitTest([{ ...rect, left: max, width: max }], max, 5), null);
  assert.equal(hitTest([{ ...rect, top: max, height: max }], 5, max), null);
});

test("outside all tiles, equally near rectangles still prefer the first stream", () => {
  const left = { left: 0, top: 0, width: 10, height: 10 };
  const right = { ...left, left: 20 };
  assert.deepEqual(hitTest([left, right], 15, 5), { index: 0, x: 1, y: 0.5 });
  assert.deepEqual(hitTest([right, left], 15, 5), { index: 0, x: 0, y: 0.5 });
});
