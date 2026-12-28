import type { ScaleMode } from "./session";
import type { Rect } from "./screens";

export interface WorkArea {
  id: string;
  area: Rect;
  scale: number;
}

export interface WindowPlacement {
  screen: string;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface MonitorLayout {
  selected: string;
  all: boolean;
  mode: ScaleMode;
  zoom: number;
  windows: { display: string; placement: WindowPlacement | null }[];
}

export function monitorLayoutKey(server: string, code: string): string {
  return "rete.monitor-layout.v1:" + JSON.stringify([server, code.replace(/\D/g, "")]);
}

function validPlacement(value: unknown): value is WindowPlacement {
  if (!value || typeof value !== "object") return false;
  const p = value as WindowPlacement;
  return typeof p.screen === "string" && Number.isFinite(p.offsetX) && Number.isFinite(p.offsetY)
    && Number.isFinite(p.width) && p.width > 0 && Number.isFinite(p.height) && p.height > 0;
}

export function readMonitorLayout(storage: Pick<Storage, "getItem">, key: string): MonitorLayout | null {
  try {
    const layout = JSON.parse(storage.getItem(key) ?? "null") as MonitorLayout | null;
    if (!layout || typeof layout.selected !== "string" || typeof layout.all !== "boolean"
      || (layout.mode !== "fit" && layout.mode !== "localFit" && layout.mode !== "native")
      || !Number.isFinite(layout.zoom) || !Array.isArray(layout.windows)
      || !layout.windows.every((w) => w && typeof w.display === "string"
        && (w.placement === null || validPlacement(w.placement)))) return null;
    return layout;
  } catch {
    return null;
  }
}

export function resolveMonitorSelection(
  selected: string | null,
  displays: readonly { name: string; primary?: boolean }[],
  detached: ReadonlySet<string>,
) {
  const attached = displays.filter((d) => !detached.has(d.name));
  const candidates = attached.length ? attached : displays;
  const display = displays.find((d) => d.name === selected)
    ?? candidates.find((d) => d.primary) ?? candidates[0];
  return { selected: display?.name ?? null, allDetached: !attached.length && displays.length > 0 };
}

export function resolveMonitorLayout(
  layout: MonitorLayout,
  displays: readonly { name: string; primary?: boolean }[],
  streamLimit: number,
) {
  const saved = new Map(layout.windows.map((w) => [w.display, w]));
  const { selected, allDetached } = resolveMonitorSelection(layout.selected, displays, new Set(saved.keys()));
  const windows = [...saved.values()]
    .filter((w) => ((layout.all && !allDetached) || w.display !== selected) && displays.some((d) => d.name === w.display))
    .slice(0, Math.max(0, Math.min(streamLimit, displays.length) - 1));
  return { selected, windows };
}

// Native rectangles use physical pixels. Browser rectangles use CSS pixels (scale = 1).
export function capturePlacement(bounds: Rect, work: WorkArea, inner = bounds): WindowPlacement {
  return {
    screen: work.id,
    offsetX: (bounds.x - work.area.x) / work.scale,
    offsetY: (bounds.y - work.area.y) / work.scale,
    width: inner.w / work.scale,
    height: inner.h / work.scale,
  };
}

export function restorePlacement(
  placement: WindowPlacement,
  screens: readonly WorkArea[],
  fallback: WorkArea,
  frame = { w: 0, h: 0 },
): Rect {
  const matched = screens.find((screen) => screen.id === placement.screen);
  const { area, scale } = matched ?? fallback;
  const size = (saved: number, available: number, chrome: number) =>
    Math.max(1, Math.min(Math.round(saved * scale), available - chrome));
  const w = size(placement.width, area.w, frame.w);
  const h = size(placement.height, area.h, frame.h);
  const offset = (saved: number, free: number) =>
    Math.round(matched ? Math.max(0, Math.min(saved * scale, free)) : free / 2);
  return {
    x: area.x + offset(placement.offsetX, Math.max(0, area.w - w - frame.w)),
    y: area.y + offset(placement.offsetY, Math.max(0, area.h - h - frame.h)),
    w,
    h,
  };
}

type BrowserScreen = Screen & { availLeft?: number; availTop?: number };

function validBrowserRect(rect: Rect): boolean {
  return Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.w) && rect.w > 0 && Number.isFinite(rect.h) && rect.h > 0;
}

function browserBounds(win: Window): Rect {
  return { x: win.screenX, y: win.screenY, w: win.outerWidth, h: win.outerHeight };
}

function browserWorkArea(s: BrowserScreen | null | undefined): WorkArea | null {
  if (!s) return null;
  const { availLeft: x, availTop: y, availWidth: w, availHeight: h } = s;
  if (x === undefined || y === undefined) return null;
  const area = { x, y, w, h };
  if (!validBrowserRect(area)) return null;
  return { id: `web:${area.x},${area.y}`, area, scale: 1 };
}

async function browserWorkAreas(win: Window, fallback: WorkArea): Promise<WorkArea[]> {
  const { getScreenDetails } = win as Window & {
    getScreenDetails?: () => Promise<{ screens: BrowserScreen[] }>;
  };
  if (!getScreenDetails) return [fallback];
  try {
    const permission = await win.navigator.permissions.query({ name: "window-management" as PermissionName });
    if (permission.state === "granted") {
      const { screens } = await getScreenDetails.call(win);
      return screens.flatMap((screen) => {
        const work = browserWorkArea(screen);
        return work ? [work] : [];
      });
    }
  } catch {
    // Window Management may be unavailable or disabled by the embedding page.
  }
  return [fallback];
}

function nativeWorkArea(m: import("@tauri-apps/api/window").Monitor): WorkArea {
  const { position, size } = m.workArea;
  return {
    id: `native:${m.name ?? ""}:${m.position.x},${m.position.y}`,
    area: { x: position.x, y: position.y, w: size.width, h: size.height },
    scale: m.scaleFactor,
  };
}

interface LayoutWindow {
  label: string;
  win: Window;
}

export async function captureWindowPlacement(target: LayoutWindow, desktop: boolean): Promise<WindowPlacement | null> {
  if (!desktop) {
    const { win } = target;
    const area = browserWorkArea(win.screen);
    const bounds = browserBounds(win);
    if (!area || !validBrowserRect(bounds)) return null;
    const placement = capturePlacement(bounds, area);
    return validPlacement(placement) ? placement : null;
  }
  const { Window: NativeWindow, monitorFromPoint } = await import("@tauri-apps/api/window");
  const win = await NativeWindow.getByLabel(target.label);
  if (!win || await win.isMinimized() || await win.isMaximized() || await win.isFullscreen()) return null;
  const [position, outer, size] = await Promise.all([win.outerPosition(), win.outerSize(), win.innerSize()]);
  const monitor = await monitorFromPoint(position.x + outer.width / 2, position.y + outer.height / 2);
  return monitor && size.width > 0 && size.height > 0
    ? capturePlacement({ ...position, w: size.width, h: size.height }, nativeWorkArea(monitor))
    : null;
}

export async function applyWindowPlacement(
  target: LayoutWindow,
  placement: WindowPlacement,
  desktop: boolean,
  active: () => boolean,
): Promise<boolean> {
  if (!desktop) {
    const { win } = target;
    const area = browserWorkArea(win.screen);
    if (!area || !validPlacement(placement) || !active()) return false;
    const areas = await browserWorkAreas(win, area);
    if (!active() || !validBrowserRect(browserBounds(win))) return false;
    const rect = restorePlacement(placement, areas, area);
    if (!validBrowserRect(rect)) return false;
    win.moveTo(rect.x, rect.y);
    win.resizeTo(rect.w, rect.h);
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!active()) return false;
    const actual = browserBounds(win);
    return validBrowserRect(actual) && Math.abs(actual.x - rect.x) <= 16 && Math.abs(actual.y - rect.y) <= 16
      && Math.abs(actual.w - rect.w) <= 16 && Math.abs(actual.h - rect.h) <= 16;
  }
  const { Window: NativeWindow, PhysicalPosition, PhysicalSize, availableMonitors, currentMonitor,
    monitorFromPoint, primaryMonitor } = await import("@tauri-apps/api/window");
  const win = await NativeWindow.getByLabel(target.label);
  if (!win) return false;
  const [monitors, fallbackMonitor, primary, position, outer, inner] = await Promise.all([
    availableMonitors(), currentMonitor(), primaryMonitor(), win.outerPosition(), win.outerSize(), win.innerSize(),
  ]);
  const current = await monitorFromPoint(position.x + outer.width / 2, position.y + outer.height / 2);
  const fallback = fallbackMonitor ?? primary ?? current ?? monitors[0];
  if (!fallback || !active()) return false;
  const areas = monitors.map(nativeWorkArea);
  const work = areas.find((area) => area.id === placement.screen) ?? nativeWorkArea(fallback);
  const chromeScale = work.scale / (current ?? fallback).scaleFactor;
  const rect = restorePlacement(placement, areas, nativeWorkArea(fallback), {
    w: Math.max(0, Math.ceil((outer.width - inner.width) * chromeScale)),
    h: Math.max(0, Math.ceil((outer.height - inner.height) * chromeScale)),
  });
  await win.setPosition(new PhysicalPosition(rect.x, rect.y));
  if (!active()) return false;
  await win.setSize(new PhysicalSize(rect.w, rect.h));
  return true;
}
