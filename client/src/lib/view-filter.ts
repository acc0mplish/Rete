import type { RemoteSession } from "./session";

export type ViewFilter = "off" | "contrast" | "red-green" | "blue-yellow";
export type ViewOptions = Readonly<{ filter: ViewFilter; lens: 0 | 2 | 3 }>;

export const LENS_SIZE = 144;
const DEFAULTS: ViewOptions = Object.freeze({ filter: "off", lens: 0 });

type SessionOptions = {
  current: ViewOptions;
  listeners: Set<() => void>;
  unsubscribe?: () => void;
};

const sessions = new WeakMap<RemoteSession, SessionOptions>();

function optionsFor(s: RemoteSession): SessionOptions {
  let options = sessions.get(s);
  if (!options) {
    options = { current: DEFAULTS, listeners: new Set() };
    sessions.set(s, options);
  }
  return options;
}

export function viewOptions(s: RemoteSession): ViewOptions {
  return sessions.get(s)?.current ?? DEFAULTS;
}

export function setViewOptions(s: RemoteSession, next: ViewOptions): void {
  if (!next) return;
  const { filter, lens } = next;
  if (filter !== "off" && filter !== "contrast" && filter !== "red-green" && filter !== "blue-yellow") return;
  if (lens !== 0 && lens !== 2 && lens !== 3) return;
  const enabled = filter !== "off" || lens !== 0;
  if (enabled && s.state !== "live") return;

  const previous = viewOptions(s);
  if (previous.filter === filter && previous.lens === lens) return;
  const options = optionsFor(s);
  options.current = enabled ? Object.freeze({ filter, lens }) : DEFAULTS;
  if (enabled) {
    options.unsubscribe ??= s.subscribe(() => {
      if (s.state !== "live") setViewOptions(s, DEFAULTS);
    });
  } else {
    options.unsubscribe?.();
    options.unsubscribe = undefined;
  }
  for (const notify of [...options.listeners]) {
    if (options.listeners.has(notify)) notify();
  }
}

export function subscribeViewOptions(s: RemoteSession, listener: () => void): () => void {
  const { listeners } = optionsFor(s);
  const notify = () => listener();
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function viewBlock(s: RemoteSession): "color" | "native" | "inactive" | null {
  if (s.state !== "live" || s.mode !== "desktop") return "inactive";
  if (s.settings.codec === "av1High" || s.encoder?.codec === "av1High") return "color";
  if (s.nativeAvailable || s.screen.querySelector(":scope > .remote-canvas.metal-ready")) return "native";
  return null;
}

export function lensCrop(
  width: number, height: number, x: number, y: number, zoom: 2 | 3,
): { x: number; y: number; size: number } | null {
  if (![width, height, x, y].every(Number.isFinite) || width <= 0 || height <= 0
    || x < 0 || y < 0 || x >= width || y >= height || (zoom !== 2 && zoom !== 3)) return null;
  const size = Math.min(LENS_SIZE / zoom, width, height);
  return {
    x: Math.min(Math.max(0, x - size / 2), width - size),
    y: Math.min(Math.max(0, y - size / 2), height - size),
    size,
  };
}
