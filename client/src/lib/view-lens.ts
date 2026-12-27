import type { RemoteSession } from "./session";
import { LENS_SIZE, lensCrop, setViewOptions, viewBlock, viewOptions } from "./view-filter.ts";

const activeLenses = new WeakMap<RemoteSession, () => void>();

export function attachLens(s: RemoteSession, zoom: 2 | 3): () => void {
  const screen = s.screen;
  const doc = screen.ownerDocument;
  const ownerWindow = doc.defaultView;
  if (!ownerWindow || doc.hidden || viewBlock(s) || (zoom !== 2 && zoom !== 3)) return () => {};

  if (viewOptions(s).lens !== zoom) return () => {};
  activeLenses.get(s)?.();
  const win = ownerWindow;
  const lens = doc.createElement("canvas");
  lens.width = lens.height = LENS_SIZE;
  lens.setAttribute("data-view-lens", "");
  lens.setAttribute("aria-hidden", "true");
  Object.assign(lens.style, {
    position: "absolute",
    pointerEvents: "none",
    width: `${LENS_SIZE}px`,
    height: `${LENS_SIZE}px`,
  });
  function disable() {
    if (viewOptions(s).lens === zoom) setViewOptions(s, { filter: "off", lens: 0 });
  }

  let context: CanvasRenderingContext2D | null;
  try {
    context = lens.getContext("2d");
  } catch {
    context = null;
  }
  if (!context) {
    disable();
    return () => {};
  }
  const ctx = context;

  const events = new AbortController();
  let frame: number | null = null;
  let pointer: PointerEvent | null = null;
  let source: HTMLCanvasElement | null = null;

  function clear() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    pointer = null;
    source = null;
    if (lens.parentNode) {
      lens.remove();
      // Discard pixels without calling into a potentially failed context.
      lens.width = LENS_SIZE;
    }
  }

  function stop() {
    if (events.signal.aborted) return;
    activeLenses.delete(s);
    events.abort();
    unsubscribe();
    clear();
  }

  function fail() {
    if (events.signal.aborted) return;
    stop();
    disable();
  }

  function eligible() {
    return !events.signal.aborted && viewOptions(s).lens === zoom
      && !doc.hidden && screen.isConnected && !viewBlock(s);
  }

  function canvasUnderPointer(x: number, y: number): HTMLCanvasElement | null {
    const hit = doc.elementFromPoint(x, y);
    if (hit?.parentElement !== screen || hit.localName !== "canvas"
      || !hit.classList.contains("remote-canvas") || doc.pointerLockElement) return null;
    // Hit testing alone also returns elements whose opacity is zero.
    for (let node: Element | null = hit; node; node = node.parentElement) {
      const style = win.getComputedStyle(node);
      if (style.visibility !== "visible" || Number(style.opacity) === 0) return null;
    }
    return hit as HTMLCanvasElement;
  }

  function draw() {
    frame = null;
    if (!eligible()) {
      stop();
      return;
    }
    if (!pointer || !source) return;
    const { clientX: x, clientY: y } = pointer;
    if (canvasUnderPointer(x, y) !== source) {
      clear();
      return;
    }

    const rect = source.getBoundingClientRect();
    const crop = lensCrop(rect.width, rect.height, x - rect.left, y - rect.top, zoom);
    const screenRect = screen.getBoundingClientRect();
    const hostRect = screen.parentElement?.getBoundingClientRect() ?? screenRect;
    const left = Math.max(0, rect.left, screenRect.left, hostRect.left);
    const top = Math.max(0, rect.top, screenRect.top, hostRect.top);
    const right = Math.min(doc.documentElement.clientWidth, rect.right, screenRect.right, hostRect.right);
    const bottom = Math.min(doc.documentElement.clientHeight, rect.bottom, screenRect.bottom, hostRect.bottom);
    if (!crop || right - left < LENS_SIZE || bottom - top < LENS_SIZE) {
      clear();
      return;
    }

    const gap = 12;
    const preferredX = x + gap + LENS_SIZE <= right ? x + gap : x - gap - LENS_SIZE;
    const preferredY = y + gap + LENS_SIZE <= bottom ? y + gap : y - gap - LENS_SIZE;
    lens.style.left = `${Math.min(Math.max(left, preferredX), right - LENS_SIZE) - screenRect.left}px`;
    lens.style.top = `${Math.min(Math.max(top, preferredY), bottom - LENS_SIZE) - screenRect.top}px`;

    try {
      ctx.clearRect(0, 0, LENS_SIZE, LENS_SIZE);
      // Scale the full bitmap into the clipped destination. The placeholder's width
      // and height attributes need not match its transferred bitmap dimensions.
      const scale = LENS_SIZE / crop.size;
      ctx.drawImage(source, -crop.x * scale, -crop.y * scale, rect.width * scale, rect.height * scale);
      if (lens.parentElement !== screen) screen.appendChild(lens);
      frame = win.requestAnimationFrame(draw);
    } catch {
      fail();
    }
  }

  function move(event: PointerEvent) {
    if (!event.isPrimary) return;
    if (!eligible()) {
      stop();
      return;
    }
    const hit = canvasUnderPointer(event.clientX, event.clientY);
    if (source !== hit) clear();
    if (!hit) return;
    source = hit;
    pointer = event;
    frame ??= win.requestAnimationFrame(draw);
  }

  const unsubscribe = s.subscribe(() => { if (!eligible()) stop(); });
  activeLenses.set(s, stop);
  lens.addEventListener("contextlost", fail, { signal: events.signal });
  const capture = { capture: true, passive: true, signal: events.signal };
  doc.addEventListener("pointermove", move, capture);
  doc.addEventListener("pointerover", move, capture);
  doc.addEventListener("pointerout", (event) => { if (!event.relatedTarget) clear(); }, capture);
  doc.addEventListener("pointercancel", clear, capture);
  doc.addEventListener("pointerup", (event) => { if (event.pointerType === "touch") clear(); }, capture);
  doc.addEventListener("visibilitychange", () => { if (doc.hidden) stop(); }, capture);
  doc.addEventListener("pointerlockchange", clear, capture);
  win.addEventListener("blur", clear, capture);
  win.addEventListener("pagehide", stop, capture);
  return stop;
}
