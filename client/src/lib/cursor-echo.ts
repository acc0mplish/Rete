export interface CursorPoint {
  readonly x: number;
  readonly y: number;
}

export interface CursorSample extends CursorPoint {
  readonly surface: string;
  // Monotonic capture time mapped to the same clock as display(nowMs).
  readonly capturedMs: number;
}

export interface CursorContext {
  readonly surface: string;
  readonly mode: "absolute" | "relative" | "game";
  readonly clicking: boolean;
  readonly dragging: boolean;
}

export interface CursorDisplay {
  readonly received: CursorPoint;
  readonly displayed: CursorPoint;
  readonly predicted: boolean;
}

const MAX_AGE_MS = 100;
const MAX_LOOKAHEAD_MS = 40;
const MAX_OFFSET_PX = 40;

export class CursorEcho {
  private enabled = false;
  private context: CursorContext | undefined;
  private latest: CursorSample | undefined;
  private previous: CursorSample | undefined;
  private predictionSample: CursorSample | undefined;

  setEnabled(enabled: boolean): void {
    const next = enabled === true;
    if (this.enabled === next) return;

    this.enabled = next;
    this.resetPrediction();
  }

  setContext(context: CursorContext): void {
    const old = this.context;
    if (old?.surface !== context.surface) {
      this.latest = undefined;
    }
    if (!old || old.surface !== context.surface || old.mode !== context.mode ||
        old.clicking !== context.clicking || old.dragging !== context.dragging) {
      this.resetPrediction();
    }
    this.context = { ...context };
  }

  receive(sample: CursorSample): void {
    if (!this.context || sample.surface !== this.context.surface ||
        !Number.isFinite(sample.x) || !Number.isFinite(sample.y) ||
        !Number.isFinite(sample.capturedMs) ||
        (this.latest && sample.capturedMs <= this.latest.capturedMs)) {
      return;
    }
    this.latest = { ...sample };
    if (this.canPredict()) {
      this.previous = this.predictionSample;
      this.predictionSample = this.latest;
    }
  }

  display(nowMs: number): CursorDisplay | undefined {
    const latest = this.latest;
    if (!latest) return undefined;

    const received = { x: latest.x, y: latest.y };
    const baseline = { received, displayed: received, predicted: false };
    const previous = this.previous;
    const age = nowMs - latest.capturedMs;
    if (!this.canPredict() || !previous || !Number.isFinite(age) ||
        age <= 0 || age >= MAX_AGE_MS) {
      return baseline;
    }

    const interval = latest.capturedMs - previous.capturedMs;
    if (interval >= MAX_AGE_MS) return baseline;

    const dx = latest.x - previous.x;
    const dy = latest.y - previous.y;
    const distance = Math.hypot(dx, dy);
    if (!Number.isFinite(distance) || distance === 0) return baseline;

    const offset = Math.min(MAX_OFFSET_PX, distance * (Math.min(age, MAX_LOOKAHEAD_MS) / interval));
    const displayed = {
      x: latest.x + (dx / distance) * offset,
      y: latest.y + (dy / distance) * offset,
    };
    if (displayed.x === latest.x && displayed.y === latest.y) return baseline;
    return { received, displayed, predicted: true };
  }

  private resetPrediction(): void {
    this.previous = undefined;
    this.predictionSample = undefined;
  }

  private canPredict(): boolean {
    const context = this.context;
    return this.enabled && context?.mode === "absolute" && !context.clicking && !context.dragging;
  }
}
