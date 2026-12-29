type ScrollAxis = {
  offset: number;
  viewport: number;
  content: number;
};

function clamp(value: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0;
}

export function minimapAxis(offset: number, viewport: number, content: number): ScrollAxis | null {
  if (!Number.isFinite(viewport) || !Number.isFinite(content) || viewport <= 0 || content <= 0) return null;
  const visible = Math.min(viewport, content);
  return { offset: clamp(offset, content - visible), viewport: visible, content };
}

export function viewportRange(axis: ScrollAxis) {
  return { start: axis.offset / axis.content, size: axis.viewport / axis.content };
}

export function minimapPointer(axis: ScrollAxis, position: number, mapSize: number): number {
  if (!Number.isFinite(mapSize) || mapSize <= 0 || !Number.isFinite(position)) return axis.offset;
  return clamp(position / mapSize * axis.content - axis.viewport / 2, axis.content - axis.viewport);
}

export function guardMinimapKeyDown(
  event: Pick<KeyboardEvent,
    "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "keyCode" |
    "defaultPrevented" | "preventDefault" | "stopPropagation"
  > & { nativeEvent: Pick<KeyboardEvent, "isComposing"> },
): boolean {
  event.stopPropagation();
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return false;
  // Isolation bypasses App's window listener. Keep its session browser guards here.
  if (event.key === "F5" || ((event.ctrlKey || event.metaKey) && ["r", "p", "f", "g", "j", "u"].includes(event.key.toLowerCase()))) {
    event.preventDefault();
    return false;
  }
  return !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export function minimapKey(x: ScrollAxis, y: ScrollAxis, key: string): { left: number; top: number } | null {
  const maxX = x.content - x.viewport;
  const maxY = y.content - y.viewport;
  switch (key) {
    case "ArrowLeft": return { left: clamp(x.offset - x.viewport / 4, maxX), top: y.offset };
    case "ArrowRight": return { left: clamp(x.offset + x.viewport / 4, maxX), top: y.offset };
    case "ArrowUp": return { left: x.offset, top: clamp(y.offset - y.viewport / 4, maxY) };
    case "ArrowDown": return { left: x.offset, top: clamp(y.offset + y.viewport / 4, maxY) };
    case "Home": return { left: 0, top: 0 };
    case "End": return { left: maxX, top: maxY };
    default: return null;
  }
}
