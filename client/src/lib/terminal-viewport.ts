import { validRgbFrame, validTerminalSize } from "./terminal-graphics.ts";
import type { RgbFrame, TerminalSize } from "./terminal-graphics.ts";

export interface TerminalPoint {
  readonly x: number;
  readonly y: number;
}

export interface TerminalViewport {
  readonly source: TerminalSize;
  readonly display: TerminalSize;
  readonly origin: TerminalPoint;
  readonly zoom: number;
}

const MAX_ZOOM = 16;
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

export function createTerminalViewport(
  source: TerminalSize, display: TerminalSize, zoom = 1, origin: TerminalPoint = { x: 0, y: 0 },
): TerminalViewport {
  if (!validTerminalSize(source) || !validTerminalSize(display)
    || !Number.isFinite(zoom) || zoom < 1 || zoom > MAX_ZOOM
    || !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) {
    throw new RangeError("Invalid terminal viewport");
  }
  const { width, height } = source;
  return {
    source: { width, height },
    display: { width: display.width, height: display.height },
    zoom,
    origin: {
      x: clamp(origin.x, width * (1 - 1 / zoom)),
      y: clamp(origin.y, height * (1 - 1 / zoom)),
    },
  };
}

// Pan offsets are in source pixels. Zoom holds a display point fixed when bounds allow.
export function panTerminalViewport(view: TerminalViewport, delta: TerminalPoint): TerminalViewport {
  return createTerminalViewport(view.source, view.display, view.zoom, {
    x: view.origin.x + delta.x,
    y: view.origin.y + delta.y,
  });
}

export function zoomTerminalViewport(
  view: TerminalViewport, zoom: number, anchor: TerminalPoint,
): TerminalViewport {
  const source = displayToSource(view, anchor);
  if (!source) throw new RangeError("Zoom anchor outside terminal viewport");
  return createTerminalViewport(view.source, view.display, zoom, {
    x: source.x - anchor.x * view.source.width / view.display.width / zoom,
    y: source.y - anchor.y * view.source.height / view.display.height / zoom,
  });
}

function inside(point: TerminalPoint, size: TerminalSize): boolean {
  return point.x >= 0 && point.x < size.width && point.y >= 0 && point.y < size.height;
}

export function displayToSource(view: TerminalViewport, point: TerminalPoint): TerminalPoint | null {
  if (!inside(point, view.display)) return null;
  const source = {
    x: view.origin.x + point.x * view.source.width / view.display.width / view.zoom,
    y: view.origin.y + point.y * view.source.height / view.display.height / view.zoom,
  };
  return inside(source, view.source) ? source : null;
}

export function sourceToDisplay(view: TerminalViewport, point: TerminalPoint): TerminalPoint | null {
  if (!inside(point, view.source)) return null;
  const display = {
    x: (point.x - view.origin.x) * view.zoom * view.display.width / view.source.width,
    y: (point.y - view.origin.y) * view.zoom * view.display.height / view.source.height,
  };
  return inside(display, view.display) ? display : null;
}

export function sampleTerminalViewport(frame: RgbFrame, view: TerminalViewport): RgbFrame {
  if (!validRgbFrame(frame) || frame.width !== view.source.width || frame.height !== view.source.height) {
    throw new RangeError("Frame does not match terminal viewport");
  }
  const { source, display, zoom, origin } = createTerminalViewport(
    view.source, view.display, view.zoom, view.origin,
  );
  const { width, height } = display;
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(origin.y + (y + 0.5) * source.height / height / zoom);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(origin.x + (x + 0.5) * source.width / width / zoom);
      const offset = (sy * source.width + sx) * 3;
      pixels.set(frame.pixels.subarray(offset, offset + 3), (y * width + x) * 3);
    }
  }
  return { width, height, pixels };
}
