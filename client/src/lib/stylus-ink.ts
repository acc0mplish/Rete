import { stylusCursor } from "./stylus-cursor.ts";
import type { StylusHostState } from "./stylus-receiver.ts";

export type StylusInkHost = { read(): StylusHostState };
export type StylusInkTool = "pen" | "eraser";
export type StylusInkPoint = Readonly<{ x: number; y: number }>;

export const INK_COLOR = "#111827";
export const INK_MIN_WIDTH = 1;
export const INK_MAX_WIDTH = 13;

// Samples carry the sender's squared pressure curve; thickness stays linear in it.
export function inkWidth(pressure: number, tool: StylusInkTool = "pen"): number {
  const curved = Math.min(1, Math.max(0, pressure));
  const width = INK_MIN_WIDTH + (INK_MAX_WIDTH - INK_MIN_WIDTH) * curved;
  return tool === "eraser" ? width * 2 : width;
}

// Draws snapshots already accepted by the local channel receiver onto a dedicated
// canvas. Only contact frames add ink; up/cancel end the stroke without painting.
export function attachStylusInk(canvas: HTMLCanvasElement, host: StylusInkHost) {
  const canvasContext = canvas.getContext("2d");
  if (canvasContext === null) throw new Error("Stylus ink requires a 2D canvas context");
  const context = canvasContext;

  let seen = host.read().revision;
  let active: { gesture: number; point: StylusInkPoint } | null = null;
  let lastReason: string | null = null;

  function draw(
    from: StylusInkPoint, to: StylusInkPoint, pressure: number, tool: StylusInkTool,
  ) {
    const width = inkWidth(pressure, tool);
    context.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
    context.strokeStyle = INK_COLOR;
    context.fillStyle = INK_COLOR;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = width;
    if (from.x === to.x && from.y === to.y) {
      context.beginPath();
      context.arc(to.x, to.y, width / 2, 0, Math.PI * 2);
      context.fill();
      return;
    }
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  }

  function sync() {
    const state = host.read();
    if (state.revision === seen) return;
    seen = state.revision;
    const frame = state.last;
    if (!frame) {
      active = null;
      return;
    }
    if (frame.phase === "cancel") {
      active = null;
      lastReason = frame.reason;
      return;
    }
    if (frame.phase === "up") {
      if (active?.gesture === frame.gesture) active = null;
      return;
    }
    const { sample } = frame;
    const tool = stylusCursor(sample).tool;
    const point = {
      x: sample.x * canvas.width,
      y: sample.y * canvas.height,
    };
    if (frame.phase === "down") {
      active = { gesture: frame.gesture, point };
      lastReason = null;
      draw(point, point, sample.pressure, tool);
      return;
    }
    if (!active || active.gesture !== frame.gesture) return;
    draw(active.point, point, sample.pressure, tool);
    active = { gesture: frame.gesture, point };
  }

  return {
    sync,
    read: () => ({
      revision: seen,
      activeGesture: active?.gesture ?? null,
      lastReason,
    }),
  };
}
