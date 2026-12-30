export const MAX_TERMINAL_EDGE = 512;
export const MAX_TERMINAL_PIXELS = 65_536;
export const KITTY_CHUNK_SIZE = 4096;

export type TerminalProtocol = "kitty" | "sixel";

export interface TerminalSize {
  readonly width: number;
  readonly height: number;
}

export interface RgbFrame extends TerminalSize {
  readonly pixels: Uint8Array;
}

export function validTerminalSize({ width, height }: TerminalSize): boolean {
  return Number.isSafeInteger(width) && width > 0 && width <= MAX_TERMINAL_EDGE
    && Number.isSafeInteger(height) && height > 0 && height <= MAX_TERMINAL_EDGE
    && width * height <= MAX_TERMINAL_PIXELS;
}

export function validRgbFrame(frame: RgbFrame): boolean {
  return validTerminalSize(frame) && frame.pixels instanceof Uint8Array
    && frame.pixels.length === frame.width * frame.height * 3;
}

export function encodeTerminalFrame(protocol: TerminalProtocol, frame: RgbFrame): string {
  if (!validRgbFrame(frame)) throw new RangeError("Invalid RGB24 frame");
  switch (protocol) {
    case "kitty": return encodeKitty(frame);
    case "sixel": return encodeSixel(frame);
    default: throw new RangeError("Unsupported terminal graphics protocol");
  }
}

function encodeKitty({ width, height, pixels }: RgbFrame): string {
  const blocks: string[] = [];
  const bytesPerChunk = KITTY_CHUNK_SIZE / 4 * 3;
  for (let offset = 0; offset < pixels.length; offset += bytesPerChunk) {
    const end = Math.min(offset + bytesPerChunk, pixels.length);
    const payload = btoa(String.fromCharCode(...pixels.subarray(offset, end)));
    const header = offset === 0 ? `a=T,t=d,f=24,s=${width},v=${height},q=2,` : "";
    blocks.push(`\x1b_G${header}m=${Number(end < pixels.length)};${payload}\x1b\\`);
  }
  return blocks.join("");
}

// Quantize to a fixed 216-color RGB cube. Each band stores only occupied
// columns per color, with blank runs encoded without painting over other colors.
function encodeSixel({ width, height, pixels }: RgbFrame): string {
  // Reserve a palette prefix so definitions cannot affect already painted bands.
  const output = [`\x1bP0;1;0q"1;1;${width};${height}`, ""];
  const palette: string[] = [];
  const defined = new Set<number>();
  for (let top = 0; top < height; top += 6) {
    if (top > 0) output.push("-");
    const planes = new Map<number, Map<number, number>>();
    for (let x = 0; x < width; x++) {
      for (let y = top; y < Math.min(top + 6, height); y++) {
        const index = (y * width + x) * 3;
        const color = Math.round(pixels[index] / 51) * 36
          + Math.round(pixels[index + 1] / 51) * 6 + Math.round(pixels[index + 2] / 51);
        let columns = planes.get(color);
        if (!columns) {
          columns = new Map();
          planes.set(color, columns);
        }
        columns.set(x, (columns.get(x) ?? 0) | (1 << (y - top)));
      }
    }
    let firstPlane = true;
    for (const [color, columns] of planes) {
      if (!firstPlane) output.push("$");
      firstPlane = false;
      if (!defined.has(color)) {
        palette.push(`#${color};2;${Math.floor(color / 36) * 20};${Math.floor(color / 6) % 6 * 20};${color % 6 * 20}`);
        defined.add(color);
      }
      output.push(`#${color}`);
      let cursor = 0;
      for (const [column, mask] of columns) {
        const gap = column - cursor;
        if (gap > 0) output.push(gap > 3 ? `!${gap}?` : "?".repeat(gap));
        output.push(String.fromCharCode(63 + mask));
        cursor = column + 1;
      }
    }
  }
  output[1] = palette.join("");
  output.push("\x1b\\");
  return output.join("");
}
