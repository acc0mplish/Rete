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

function validRect(rect: Rect): boolean {
  return Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.w) && rect.w > 0 && Number.isFinite(rect.h) && rect.h > 0
    && Number.isFinite(rect.x + rect.w) && Number.isFinite(rect.y + rect.h);
}

function browserBounds(win: Window): Rect {
  return { x: win.screenX, y: win.screenY, w: win.outerWidth, h: win.outerHeight };
}

function browserWorkArea(s: BrowserScreen | null | undefined): WorkArea | null {
  if (!s) return null;
  const { availLeft: x, availTop: y, availWidth: w, availHeight: h } = s;
  if (x === undefined || y === undefined) return null;
  const area = { x, y, w, h };
  if (!validRect(area)) return null;
  return { id: `web:${area.x},${area.y}`, area, scale: 1 };
}

async function browserWorkAreas(win: Window): Promise<WorkArea[] | null> {
  const { getScreenDetails } = win as Window & {
    getScreenDetails?: () => Promise<{ screens: BrowserScreen[] }>;
  };
  if (!getScreenDetails) return null;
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
  return null;
}

type NativeMonitor = import("@tauri-apps/api/window").Monitor;

function nativeMonitorId(m: NativeMonitor): string {
  return `native:${m.name ?? ""}:${m.position.x},${m.position.y}`;
}

function nativeWorkArea(m: NativeMonitor | null): WorkArea | null {
  if (!m || !Number.isFinite(m.position.x) || !Number.isFinite(m.position.y)
    || !Number.isFinite(m.scaleFactor) || m.scaleFactor <= 0) return null;
  const { position, size } = m.workArea;
  const area = { x: position.x, y: position.y, w: size.width, h: size.height };
  if (!validRect(area)) return null;
  return {
    id: nativeMonitorId(m),
    area,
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
    if (!area || !validRect(bounds)) return null;
    const placement = capturePlacement(bounds, area);
    return validPlacement(placement) ? placement : null;
  }
  const { Window: NativeWindow, monitorFromPoint } = await import("@tauri-apps/api/window");
  const win = await NativeWindow.getByLabel(target.label);
  if (!win || await win.isMinimized() || await win.isMaximized() || await win.isFullscreen()) return null;
  const [position, outer, size] = await Promise.all([win.outerPosition(), win.outerSize(), win.innerSize()]);
  const bounds = { ...position, w: size.width, h: size.height };
  if (!validRect(bounds) || !validRect({ ...position, w: outer.width, h: outer.height })) return null;
  const work = nativeWorkArea(await monitorFromPoint(position.x + outer.width / 2, position.y + outer.height / 2));
  if (!work) return null;
  const placement = capturePlacement(bounds, work);
  return validPlacement(placement) ? placement : null;
}

export async function applyWindowPlacement(
  target: LayoutWindow,
  placement: WindowPlacement,
  desktop: boolean,
  active: () => boolean,
): Promise<boolean> {
  if (!validPlacement(placement) || !active()) return false;
  if (!desktop) {
    const { win } = target;
    const latest = await browserWorkAreas(win);
    if (!active() || !validRect(browserBounds(win))) return false;
    const current = browserWorkArea(win.screen);
    const fallback = latest?.length
      ? latest.find((area) => area.id === current?.id) ?? latest[0]
      : current;
    if (!fallback) return false;
    const rect = restorePlacement(placement, latest ?? [fallback], fallback);
    if (!validRect(rect)) return false;
    win.moveTo(rect.x, rect.y);
    win.resizeTo(rect.w, rect.h);
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!active()) return false;
    const actual = browserBounds(win);
    return validRect(actual) && Math.abs(actual.x - rect.x) <= 16 && Math.abs(actual.y - rect.y) <= 16
      && Math.abs(actual.w - rect.w) <= 16 && Math.abs(actual.h - rect.h) <= 16;
  }
  const { Window: NativeWindow, PhysicalPosition, PhysicalSize, availableMonitors, currentMonitor,
    monitorFromPoint, primaryMonitor } = await import("@tauri-apps/api/window");
  const win = await NativeWindow.getByLabel(target.label);
  if (!win) return false;
  const [monitors, fallbackMonitor, primary, position, outer, inner] = await Promise.all([
    availableMonitors(), currentMonitor(), primaryMonitor(), win.outerPosition(), win.outerSize(), win.innerSize(),
  ]);
  if (!active() || !validRect({ ...position, w: outer.width, h: outer.height })
    || !validRect({ ...position, w: inner.width, h: inner.height })) return false;
  const areas = monitors.map(nativeWorkArea).filter((area) => area !== null);
  if (monitors.length && !areas.length) return false;
  const current = await monitorFromPoint(position.x + outer.width / 2, position.y + outer.height / 2);
  const liveArea = (monitor: NativeMonitor | null) =>
    monitors.length && monitor
      ? areas.find((area) => area.id === nativeMonitorId(monitor))
      : nativeWorkArea(monitor);
  const currentArea = liveArea(current);
  const fallback = liveArea(fallbackMonitor) ?? liveArea(primary) ?? currentArea ?? areas[0];
  if (!fallback || !active()) return false;
  const work = areas.find((area) => area.id === placement.screen) ?? fallback;
  const sourceScale = current && Number.isFinite(current.scaleFactor) && current.scaleFactor > 0
    ? current.scaleFactor
    : (currentArea ?? fallback).scale;
  const chromeScale = work.scale / sourceScale;
  if (!Number.isFinite(chromeScale) || chromeScale <= 0) return false;
  const frame = {
    w: Math.max(0, Math.ceil((outer.width - inner.width) * chromeScale)),
    h: Math.max(0, Math.ceil((outer.height - inner.height) * chromeScale)),
  };
  if (work.area.w - frame.w < 1 || work.area.h - frame.h < 1) return false;
  const rect = restorePlacement(placement, areas, fallback, frame);
  if (!validRect(rect)) return false;
  await win.setPosition(new PhysicalPosition(rect.x, rect.y));
  if (!active()) return false;
  await win.setSize(new PhysicalSize(rect.w, rect.h));
  if (!active()) return false;
  try {
    const [actualPosition, actualSize] = await Promise.all([win.outerPosition(), win.innerSize()]);
    if (!active()) return false;
    const actual = { x: actualPosition.x, y: actualPosition.y, w: actualSize.width, h: actualSize.height };
    return validRect(actual) && Math.abs(actual.x - rect.x) <= 16 && Math.abs(actual.y - rect.y) <= 16
      && Math.abs(actual.w - rect.w) <= 16 && Math.abs(actual.h - rect.h) <= 16;
  } catch {
    return false;
  }
}
