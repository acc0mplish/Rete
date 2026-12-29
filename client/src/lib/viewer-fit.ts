import { fitSize } from "./fit.ts";

export type ViewerFitContext = {
  sid: number;
  connection: number;
  revision: number;
  display: string;
  width: number;
  height: number;
  dpr: number;
  sourceWidth: number;
  sourceHeight: number;
  scale: number;
  frameWidth: number;
  frameHeight: number;
  mode: "fit" | "native" | "localFit";
  zoom: number;
};

export type ViewerFitPlan = Readonly<{
  width: number;
  height: number;
  percent: number;
  sourceWidth: number;
  sourceHeight: number;
  scale: number;
}>;

export type ViewerFitState = "idle" | "applied" | "restored" | "conflict";
export type ViewerFitRestore = Readonly<{ mode: "fit" | "native"; zoom: number }>;

type Preview = {
  plan: ViewerFitPlan;
  context: Readonly<ViewerFitContext>;
  restore: ViewerFitRestore;
};

function sameTarget(a: Readonly<ViewerFitContext>, b: ViewerFitContext): boolean {
  return a.sid === b.sid && a.connection === b.connection && a.revision === b.revision
    && a.display === b.display && a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight
    && a.scale === b.scale && a.frameWidth === b.frameWidth && a.frameHeight === b.frameHeight;
}

export class ViewerFit {
  #preview: Preview | null = null;
  #applied: Preview | null = null;
  #state: ViewerFitState = "idle";

  get state(): ViewerFitState { return this.#state; }
  get ticket(): ViewerFitPlan | null { return this.#applied?.plan ?? null; }

  plan(ctx: ViewerFitContext | null): ViewerFitPlan | null {
    this.#preview = null;
    if (!ctx || this.#applied) return null;

    const context = { ...ctx };
    const { sid, connection, revision, display, width, height, dpr, sourceWidth, sourceHeight,
      scale, frameWidth, frameHeight, mode, zoom } = context;
    if (mode !== "fit" && mode !== "native") return null;
    if (![sid, connection, revision].every((value) => Number.isSafeInteger(value) && value >= 0)
      || typeof display !== "string" || !display.trim()
      || ![width, height, dpr, scale, zoom].every((value) => Number.isFinite(value) && value > 0)) return null;

    const pixelWidth = Math.floor(width * dpr);
    const pixelHeight = Math.floor(height * dpr);
    if (![pixelWidth, pixelHeight, sourceWidth, sourceHeight, frameWidth, frameHeight]
      .every((value) => Number.isSafeInteger(value) && value > 0)) return null;

    const { w, h } = fitSize(frameWidth, frameHeight, pixelWidth, pixelHeight);
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h)) return null;
    const plan = Object.freeze({ width: w, height: h, percent: Math.round(w / frameWidth * 100),
      sourceWidth, sourceHeight, scale });
    this.#preview = { plan, context, restore: Object.freeze({ mode, zoom }) };
    return plan;
  }

  cancel(plan: ViewerFitPlan): void {
    if (this.#preview?.plan === plan) this.#preview = null;
  }

  apply(plan: ViewerFitPlan, ctx: ViewerFitContext | null): boolean {
    const preview = this.#preview;
    if (!preview || preview.plan !== plan) return false;
    this.#preview = null;
    const { context } = preview;
    if (!ctx || !sameTarget(context, ctx) || context.mode !== ctx.mode || context.zoom !== ctx.zoom
      || context.width !== ctx.width || context.height !== ctx.height || context.dpr !== ctx.dpr) return false;

    this.#applied = preview;
    this.#state = "applied";
    return true;
  }

  undo(ticket: ViewerFitPlan, ctx: ViewerFitContext | null): ViewerFitRestore | null {
    const applied = this.#applied;
    if (!applied || applied.plan !== ticket || !ctx || ctx.mode !== "localFit" || ctx.zoom !== 1
      || !sameTarget(applied.context, ctx)) return null;

    this.#applied = null;
    this.#state = "restored";
    return applied.restore;
  }

  release(): ViewerFitRestore | null {
    const restore = this.#applied?.restore ?? null;
    this.clear();
    return restore;
  }

  clear(): void {
    this.#preview = null;
    this.#applied = null;
    this.#state = "idle";
  }

  conflict(): void {
    this.clear();
    this.#state = "conflict";
  }
}
