export type Point = Readonly<{ x: number; y: number }>;
export type Region = Readonly<Point & { width: number; height: number }>;
export type Mark = Readonly<{ kind: "line" | "rectangle"; from: Point; to: Point }>;

export function canvasPoint(client: Point, bounds: Region, width: number, height: number): Point {
  return {
    x: Math.max(0, Math.min(width, (client.x - bounds.x) * width / bounds.width)),
    y: Math.max(0, Math.min(height, (client.y - bounds.y) * height / bounds.height)),
  };
}

export function cropRegion(from: Point, to: Point): Region | undefined {
  if (from.x === to.x || from.y === to.y) return undefined;
  const x = Math.floor(Math.min(from.x, to.x));
  const y = Math.floor(Math.min(from.y, to.y));
  return {
    x, y,
    width: Math.ceil(Math.max(from.x, to.x)) - x,
    height: Math.ceil(Math.max(from.y, to.y)) - y,
  };
}

export function drawMark(ctx: CanvasRenderingContext2D, { kind, from, to }: Mark, color: string) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  if (kind === "rectangle") {
    ctx.strokeRect(from.x, from.y, to.x - from.x, to.y - from.y);
  } else {
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }
}
