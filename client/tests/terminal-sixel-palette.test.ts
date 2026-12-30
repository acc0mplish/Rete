import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeTerminalFrame } from "../src/lib/terminal-graphics.ts";

test("Sixel defines the quadrant palette up front and selects every band plane", () => {
  const width = 192;
  const height = 96;
  const red = [255, 0, 0];
  const green = [0, 255, 0];
  const blue = [0, 0, 255];
  const yellow = [255, 255, 0];
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = y < 48 ? (x < 96 ? red : green) : (x < 96 ? blue : yellow);
      pixels.set(rgb, (y * width + x) * 3);
    }
  }

  const graphics = encodeTerminalFrame("sixel", { width, height, pixels });
  const header = '\x1bP0;1;0q"1;1;192;96';
  const palette = "#180;2;100;0;0#30;2;0;100;0#5;2;0;0;100#210;2;100;100;0";
  assert.ok(graphics.startsWith(header + palette));
  assert.ok(graphics.endsWith("\x1b\\"));
  const bands = graphics.slice(header.length + palette.length, -2).split("-");
  assert.equal(bands.length, height / 6);

  const colors = new Map([[180, red], [30, green], [5, blue], [210, yellow]]);
  const decoded = new Uint8Array(pixels.length);
  for (const [band, data] of bands.entries()) {
    const planes = data.split("$");
    assert.equal(planes.length, 2);
    const expectedSelectors = band < 8 ? [180, 30] : [5, 210];
    for (const [index, plane] of planes.entries()) {
      // A plain selector must precede any raster data, including the first plane.
      const match = /^#(\d+)((?:!\d+[?-~]|[?-~])+)$/.exec(plane);
      assert.ok(match, `Invalid selector or raster in band ${band}, plane ${index}`);
      const selector = Number(match[1]);
      assert.equal(selector, expectedSelectors[index]);
      const rgb = colors.get(selector);
      assert.ok(rgb);
      let x = 0;
      for (const [, repeat, cell] of match[2].matchAll(/(?:!(\d+))?([?-~])/g)) {
        const count = Number(repeat ?? 1);
        const mask = cell.charCodeAt(0) - 63;
        assert.ok(count > 0 && x + count <= width);
        for (const end = x + count; x < end; x++) {
          for (let bit = 0; bit < 6; bit++) {
            if (mask & (1 << bit)) decoded.set(rgb, ((band * 6 + bit) * width + x) * 3);
          }
        }
      }
    }
  }
  assert.deepEqual(decoded, pixels);
});
