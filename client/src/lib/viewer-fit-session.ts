import type { DisplayInfo, VirtualDisplaySettings, VirtualDisplayStatus, VirtualLayoutStatus, VirtualMonitor } from "./api";
import { fitSize, viewMaxShort } from "./fit";
import type { WindowPlacement } from "./monitor-layout";
import type { Popout } from "./popout";
import { layoutTiles, placeDisplays } from "./screens";
import type { ScaleMode } from "./session";
import { ViewerFit, type ViewerFitContext, type ViewerFitPlan } from "./viewer-fit";

type Measurement = Pick<ViewerFitContext, "width" | "height" | "dpr" | "frameWidth" | "frameHeight">;
export function measureViewer(host: HTMLElement | null, frame?: { w: number; h: number }): Measurement | null {
  if (!host?.isConnected || !frame) return null;
  const { width, height } = host.getBoundingClientRect();
  const dpr = host.ownerDocument.defaultView?.devicePixelRatio ?? 0;
  const pixels = [Math.floor(width * dpr), Math.floor(height * dpr), frame.w, frame.h];
  if (![width, height, dpr].every((value) => Number.isFinite(value) && value > 0)
    || !pixels.every((value) => Number.isSafeInteger(value) && value > 0)) return null;
  return { width, height, dpr, frameWidth: frame.w, frameHeight: frame.h };
}

export function sameDisplaySettings(a: VirtualDisplaySettings, b: VirtualDisplaySettings, matchFollow = true) {
  return a.width === b.width && a.height === b.height && a.scale === b.scale && (!matchFollow || a.follow === b.follow);
}

export function sameLayoutSettings(a: VirtualMonitor[], b: VirtualMonitor[], matchFollow = false) {
  return a.length === b.length && a.every(({ settings, position }, i) =>
    position === b[i].position && sameDisplaySettings(settings, b[i].settings, matchFollow));
}

function sameTarget(a: ViewerFitContext | null, b: ViewerFitContext | null) {
  return !!a && !!b && a.sid === b.sid && a.connection === b.connection && a.revision === b.revision
    && a.display === b.display && a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight && a.scale === b.scale;
}

export class ViewerFitSession {
  private readonly controller = new ViewerFit();
  private approval: { plan: ViewerFitPlan; target: ViewerFitContext } | null = null;
  private displayRequest?: VirtualDisplaySettings;
  private layoutRequest?: VirtualMonitor[] | null;
  revision = 0;

  get state() { return this.controller.state; }
  get ticket() { return this.controller.ticket; }
  get pending() { return !!this.displayRequest || this.layoutRequest !== undefined; }

  request(command: { cmd: "virtualDisplay"; settings: VirtualDisplaySettings } | { cmd: "virtualLayout"; monitors: VirtualMonitor[] }) {
    ++this.revision;
    if (command.cmd === "virtualDisplay") this.displayRequest = { ...command.settings };
    else this.layoutRequest = command.monitors.map(({ position, settings }) => ({ position, settings: { ...settings } }));
  }

  reportDisplay(status: VirtualDisplayStatus | null) {
    if (status?.state !== "ready") return;
    if (this.displayRequest && sameDisplaySettings(this.displayRequest, status.settings)) this.displayRequest = undefined;
    if (this.layoutRequest === null) this.layoutRequest = undefined;
  }

  reportLayout(status: VirtualLayoutStatus | null) {
    if (!this.layoutRequest || !status || !sameLayoutSettings(this.layoutRequest, status.monitors, true)) return;
    if (status.state === "ready") this.layoutRequest = undefined;
    if (status.state === "prepared" && this.layoutRequest?.length === 0) this.layoutRequest = null;
  }

  plan(context: ViewerFitContext | null) {
    const plan = this.controller.plan(context);
    if (!this.ticket) this.approval = plan && context ? { plan, target: context } : null;
    return plan;
  }
  cancel(plan: ViewerFitPlan) {
    this.controller.cancel(plan);
    if (!this.ticket && this.approval?.plan === plan) this.approval = null;
  }
  apply(plan: ViewerFitPlan, context: ViewerFitContext | null) {
    if (this.ticket || this.approval?.plan !== plan) return false;
    if (this.controller.apply(plan, context)) return true;
    this.approval = null;
    return false;
  }
  undo(ticket: ViewerFitPlan, context: ViewerFitContext | null) {
    const target = this.approval?.target;
    if (this.ticket !== ticket || !context || !target || !sameTarget(target, context)) return null;
    // Switching view modes can change the encoder's output size on the same display.
    const restore = this.controller.undo(ticket, { ...context, frameWidth: target.frameWidth, frameHeight: target.frameHeight });
    if (restore) this.approval = null;
    return restore;
  }

  clear() {
    const applied = !!this.ticket;
    this.controller.clear();
    this.approval = null;
    return applied;
  }

  reconcile(context: ViewerFitContext | null, reset: boolean, mode: ScaleMode, zoom: number) {
    if (!reset && (!this.approval || (sameTarget(this.approval.target, context)
      && (!this.ticket || (mode === "localFit" && zoom === 1))))) return null;
    const restore = this.controller.release();
    this.approval = null;
    ++this.revision;
    if (reset) this.displayRequest = this.layoutRequest = undefined;
    else this.controller.conflict();
    return mode === "localFit" && zoom === 1 ? restore : null;
  }

  static size(area: Measurement | null, zoom: number | null) {
    if (!area) return null;
    const { width, height, dpr, frameWidth, frameHeight } = area;
    const { w, h } = zoom === null ? fitSize(frameWidth, frameHeight, Math.floor(width * dpr), Math.floor(height * dpr))
      : { w: Math.round(frameWidth * zoom), h: Math.round(frameHeight * zoom) };
    return { width: w, height: h, percent: Math.round(w / frameWidth * 100) };
  }
}

export function updateScaleView(
  session: { scaleMode: ScaleMode; zoom: number }, host: HTMLElement | null, screen: HTMLElement,
  mode: ScaleMode, zoom: number, interactive: boolean, layout: () => void,
) {
  const beforeHost = host?.getBoundingClientRect();
  const before = host && screen.getBoundingClientRect();
  // Keep the same point centered when zoom changes to avoid jumping to the top-left.
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const focus = beforeHost && before && before.width > 0 && before.height > 0
    ? {
        x: clamp((beforeHost.left + beforeHost.width / 2 - before.left) / before.width),
        y: clamp((beforeHost.top + beforeHost.height / 2 - before.top) / before.height),
      }
    : null;
  session.scaleMode = mode;
  session.zoom = zoom;
  host?.classList.toggle("native", mode === "native" && interactive);
  layout();
  if (host && mode !== "native") {
    host.scrollLeft = host.scrollTop = 0;
  } else if (host && beforeHost && focus) {
    const after = screen.getBoundingClientRect();
    host.scrollLeft += after.left + focus.x * after.width - (beforeHost.left + beforeHost.width / 2);
    host.scrollTop += after.top + focus.y * after.height - (beforeHost.top + beforeHost.height / 2);
  }
}

export async function captureMonitorWindows(
  popouts: ReadonlyMap<string, { name: string; popout: Popout }>,
  capture: (popout: Popout) => Promise<WindowPlacement | null>,
) {
  const before = [...popouts.values()];
  const closed = ({ popout }: { popout: Popout }) => popout.closed || popout.win.closed;
  if (before.some(closed)) return null;
  const windows = await Promise.all(before.map(async ({ name, popout }) => ({
    display: name,
    placement: popout.fullscreen || popout.hidden ? null : await capture(popout).catch(() => null),
  })));
  return () => before.length === popouts.size && before.every((entry) => popouts.get(entry.name)?.popout === entry.popout
    && !closed(entry)) ? windows : null;
}

export function displaySnapshot(displays: DisplayInfo[]) {
  const before = displays.map(({ name, primary, width, height, x, y }) => [name, primary, width, height, x, y]);
  return (after: DisplayInfo[]) => before.length === after.length && after.every(({ name, primary, width, height, x, y }, i) =>
    before[i].every((value, j) => value === [name, primary, width, height, x, y][j]));
}

export function wantedDisplays(
  displays: DisplayInfo[], name: string | null, saved: boolean, current: number,
  limit: number, popouts: ReadonlyMap<string, unknown>, all: boolean,
) {
  const n = displays.length;
  if (!n) return [];
  let first = displays.findIndex((d) => d.name === name);
  if (first < 0 && saved) first = displays.findIndex((d) => d.primary);
  if (first < 0) first = current >= 0 && current < n ? current : 0;
  if (limit < 2) return [first];
  const popped = (i: number) => popouts.has(displays[i].name);
  const rest = displays.map((_, i) => i).filter((i) => i !== first && (all || popped(i)));
  const order = [first, ...rest];
  if (order.length <= limit) return order;
  const keep = new Set(order.filter((i) => i === first || popped(i)).slice(0, limit));
  for (const i of order) if (keep.size < limit) keep.add(i);
  return order.filter((i) => keep.has(i));
}

export function wantedStreamView(
  ds: number[], displays: DisplayInfo[], vp: { w: number; h: number } | null,
  homeOf: (display: number) => { viewport: { w: number; h: number } | null } | null,
) {
  const limits = ds.map(() => 0);
  // In the main window, only default fit mode and overview thumbnails cap resolution by rendered size. Pop-outs use their own window size.
  const main = ds.map((_, k) => k).filter((k) => !homeOf(ds[k]));
  const infos = main.map((k) => displays[ds[k]]);
  if (vp && infos.length === 1) {
    limits[main[0]] = viewMaxShort(infos[0].width, infos[0].height, vp.w, vp.h);
  } else if (vp && infos.length > 1) {
    const { tiles } = layoutTiles(placeDisplays(infos), vp);
    infos.forEach((d, j) => (limits[main[j]] = viewMaxShort(d.width, d.height, tiles[j].w, tiles[j].h)));
  }
  return ds.map((display, k) => {
    const area = homeOf(display)?.viewport;
    const d = displays[display];
    return { display, maxShort: area ? viewMaxShort(d.width, d.height, area.w, area.h) : limits[k] };
  });
}
