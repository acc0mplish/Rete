import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeTerminalFrame } from "../src/lib/terminal-graphics.ts";
import type { RgbFrame } from "../src/lib/terminal-graphics.ts";
import { createTerminalSurface } from "../src/lib/terminal-surface.ts";
import type { TerminalCapabilities, TerminalEligibility } from "../src/lib/terminal-surface.ts";
import {
  createTerminalViewport, displayToSource, panTerminalViewport, sampleTerminalViewport,
  sourceToDisplay, zoomTerminalViewport,
} from "../src/lib/terminal-viewport.ts";

test("Kitty chunks reconstruct exact RGB24 bytes and carry metadata only on the first chunk", () => {
  const pixels = Uint8Array.from({ length: 64 * 48 * 3 }, (_, i) => i % 251);
  const graphics = encodeTerminalFrame("kitty", { width: 64, height: 48, pixels });
  const chunks = graphics.split("\x1b\\");
  const packet = (header: string, data: Uint8Array) =>
    `\x1b_G${header};${Buffer.from(data).toString("base64")}`;
  assert.deepEqual(chunks, [
    packet("a=T,t=d,f=24,s=64,v=48,q=2,m=1", pixels.subarray(0, 3072)),
    packet("m=1", pixels.subarray(3072, 6144)),
    packet("m=0", pixels.subarray(6144)),
    "",
  ]);
  assert.deepEqual(
    Buffer.concat(chunks.slice(0, -1).map((chunk) => {
      const payload = chunk.split(";")[1];
      assert.ok(payload.length <= 4096);
      return Buffer.from(payload, "base64");
    })),
    Buffer.from(pixels),
  );
});

// Decode the emitted Sixel subset, including palette percentages, band motion,
// carriage returns, and repeat counts.
function decodeSixel(sequence: string, width: number, height: number): Uint8Array {
  const prefix = `\x1bP0;1;0q"1;1;${width};${height}`;
  assert.ok(sequence.startsWith(prefix));
  assert.ok(sequence.endsWith("\x1b\\"));
  const body = sequence.slice(prefix.length, -2);
  const colors = new Map<number, number[]>();
  const pixels = new Uint8Array(width * height * 3);
  let x = 0;
  let y = 0;
  let color = 0;
  let consumed = 0;
  for (const token of body.matchAll(/#(\d+)(?:;2;(\d+);(\d+);(\d+))?|\$|-|(?:!(\d+))?([?-~])/g)) {
    assert.equal(token.index, consumed);
    consumed += token[0].length;
    if (token[1]) {
      color = Number(token[1]);
      if (token[2]) {
        colors.set(color, token.slice(2, 5).map((value) => Math.round(Number(value) * 255 / 100)));
      }
    } else if (token[0] === "$" || token[0] === "-") {
      x = 0;
      if (token[0] === "-") y += 6;
    } else {
      const mask = token[6].charCodeAt(0) - 63;
      const count = Number(token[5] ?? 1);
      for (let i = 0; i < count; i++, x++) {
        assert.ok(x < width);
        for (let bit = 0; bit < 6; bit++) {
          if (mask & (1 << bit)) {
            assert.ok(y + bit < height);
            const rgb = colors.get(color);
            assert.ok(rgb);
            pixels.set(rgb, ((y + bit) * width + x) * 3);
          }
        }
      }
    }
  }
  assert.equal(consumed, body.length);
  return pixels;
}

test("Sixel reconstructs palette pixels across transparent gaps and partial bands", () => {
  const width = 9;
  const height = 7;
  const pixels = new Uint8Array(width * height * 3);
  for (let x = 0; x < width; x++) {
    pixels.set([51, 102, 153], ((x % 2 ? 1 : 6) * width + x) * 3);
  }
  pixels.set([255, 0, 204], 8 * 3);
  const graphics = encodeTerminalFrame("sixel", { width, height, pixels });
  assert.match(graphics, /!8\?/);
  assert.deepEqual(decodeSixel(graphics, width, height), pixels);
});

const frame = { width: 1, height: 1, pixels: Uint8Array.of(255, 0, 51) };
const access: TerminalEligibility = {
  featureEnabled: true, policyAllowed: true, tier: "free",
  senderCapable: true, receiverCapable: true, userApproved: true,
};
const capabilities: TerminalCapabilities = {
  outputIsTty: true, route: "direct", kittyConfirmed: true, sixelConfirmed: false,
};

test("Invalid RGB dimensions and byte lengths are rejected before output", () => {
  const surface = createTerminalSurface(() => ({ access, capabilities }), assert.fail);
  const malformed: RgbFrame[] = [
    { ...frame, width: 0 }, { ...frame, width: -1 }, { ...frame, height: 1.5 },
    { ...frame, width: NaN }, { ...frame, height: Infinity }, { ...frame, width: 513 },
    { ...frame, width: 512, height: 129 }, { ...frame, pixels: Uint8Array.of(1, 2) },
    { ...frame, pixels: Uint8Array.of(1, 2, 3, 4) },
  ];
  for (const input of malformed) {
    assert.throws(() => encodeTerminalFrame("kitty", input), RangeError);
    assert.throws(() => encodeTerminalFrame("sixel", input), RangeError);
    assert.deepEqual(surface.render(input), {
      ok: false, reason: "invalid-frame", message: "Invalid RGB frame or viewport.",
    });
  }
});

test("Every eligibility condition is required on each render, and revocation is permanent", () => {
  let current = access;
  const written: string[] = [];
  const surface = createTerminalSurface(() => ({ access: current, capabilities }), (value) => written.push(value));
  assert.deepEqual(surface.render(frame), { ok: true, protocol: "kitty" });
  for (const key of ["featureEnabled", "policyAllowed", "senderCapable", "receiverCapable", "userApproved"] as const) {
    current = { ...access, [key]: false };
    assert.match(JSON.stringify(surface.render(frame)), /not-eligible/);
  }
  current = { ...access, tier: "other" };
  assert.match(JSON.stringify(surface.render(frame)), /not-eligible/);
  surface.revoke();
  current = access;
  assert.match(JSON.stringify(surface.render(frame)), /revoked/);
  assert.equal(written.length, 1);
});

test("Unsupported, unproven, and multiplexed terminals produce diagnostics without writes", () => {
  const cases: TerminalCapabilities[] = [
    { ...capabilities, outputIsTty: false }, { ...capabilities, kittyConfirmed: false },
    { ...capabilities, route: "unknown" }, { ...capabilities, route: "multiplexed" },
  ];
  for (const caps of cases) {
    const surface = createTerminalSurface(() => ({ access, capabilities: caps }), assert.fail, "ko");
    const result = surface.render(frame);
    assert.equal(result.ok, false);
    if (result.ok) assert.fail("Expected terminal diagnostic");
    assert.equal(result.reason, caps.route === "multiplexed" ? "multiplexed" : "unsupported");
    assert.match(result.message, /[가-힣]/);
    assert.doesNotMatch(result.message, /\x1b/);
  }
});

test("Viewport zoom preserves its anchor, pan clamps, and offscreen points are rejected", () => {
  const base = createTerminalViewport({ width: 8, height: 4 }, { width: 16, height: 8 });
  const anchor = { x: 8, y: 4 };
  const zoomed = zoomTerminalViewport(base, 2, anchor);
  assert.deepEqual(displayToSource(zoomed, anchor), { x: 4, y: 2 });
  assert.deepEqual(sourceToDisplay(zoomed, { x: 4, y: 2 }), anchor);
  const panned = panTerminalViewport(zoomed, { x: 100, y: -100 });
  assert.deepEqual(panned.origin, { x: 4, y: 0 });
  assert.equal(sourceToDisplay(panned, { x: 0, y: 0 }), null);
  assert.equal(displayToSource(panned, { x: 16, y: 0 }), null);
  assert.throws(() => zoomTerminalViewport(base, Infinity, anchor), RangeError);
  assert.throws(() => panTerminalViewport(base, { x: NaN, y: 0 }), RangeError);
});

test("Surface outputs the viewport's sampled pixels and rejects mismatched frames", () => {
  const image = { width: 2, height: 1, pixels: Uint8Array.of(255, 0, 0, 0, 255, 0) };
  const view = createTerminalViewport(image, frame, 2, { x: 1, y: 0 });
  assert.deepEqual(sampleTerminalViewport(image, view).pixels, Uint8Array.of(0, 255, 0));
  const written: string[] = [];
  const surface = createTerminalSurface(() => ({
    access, capabilities: { ...capabilities, kittyConfirmed: false, sixelConfirmed: true },
  }), (value) => written.push(value));
  assert.deepEqual(surface.render(image, view), { ok: true, protocol: "sixel" });
  assert.deepEqual(decodeSixel(written[0], 1, 1), Uint8Array.of(0, 255, 0));
  assert.match(JSON.stringify(surface.render(frame, view)), /invalid-frame/);
  assert.equal(written.length, 1);
});
