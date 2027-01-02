export type FramePacingSource = "present-callback" | "receive";
export type FramePacingMode = "active" | "idle" | "background" | "reconnecting" | "unknown";

type ExcludedCounts = { idle: number; background: number; reconnecting: number; unknown: number };

export type FramePacingSnapshot = {
  source: FramePacingSource;
  mode: FramePacingMode;
  thresholdMs: number | null;
  intervalSamples: number;
  p95Ms: number | null;
  p99Ms: number | null;
  freezeCount: number | null;
  frozenMs: number | null;
  ongoingMs: number | null;
  lastRecoveredGapMs: number | null;
  excluded: { idle: number; background: number; reconnecting: number; unknown: number };
};

const MAX_CAPACITY = 4096;

function isMode(value: unknown): value is FramePacingMode {
  return value === "active" || value === "idle" || value === "background" || value === "reconnecting" || value === "unknown";
}

function thresholdFor(fps: number): number {
  const raw = 3000 / fps;
  return Number.isFinite(raw) ? Math.max(100, raw) : Number.MAX_VALUE;
}

function addDuration(left: number, right: number): number {
  const sum = left + right;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
}

function nearestRank(sorted: number[], percent: number): number {
  const rank = Math.ceil((percent * sorted.length) / 100);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

// Local, source-isolated frame evidence. "present-callback" is a renderer
// callback proxy, never a claim about a physical display.
export class FramePacing {
  private readonly source: FramePacingSource;
  private readonly capacity: number;
  private mode: FramePacingMode;
  private activeFps: number | null;
  private thresholdMs: number | null;
  private clockMs: number;
  private configured: boolean;
  private lastFrameAt: number | null;
  private samples: number[];
  private sampleIndex: number;
  private closedFreezes: number;
  private closedFrozenMs: number;
  private hasClosedEvidence: boolean;
  private lastRecoveredGap: number | null;
  private excluded: ExcludedCounts;

  constructor(source: FramePacingSource, capacity: number = 600) {
    if (source !== "present-callback" && source !== "receive") {
      throw new Error("FramePacing source must be present-callback or receive");
    }
    if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
      throw new Error(`FramePacing capacity must be an integer between 1 and ${MAX_CAPACITY}`);
    }
    this.source = source;
    this.capacity = capacity;
    this.mode = "unknown";
    this.activeFps = null;
    this.thresholdMs = null;
    this.clockMs = 0;
    this.configured = false;
    this.lastFrameAt = null;
    this.samples = [];
    this.sampleIndex = 0;
    this.closedFreezes = 0;
    this.closedFrozenMs = 0;
    this.hasClosedEvidence = false;
    this.lastRecoveredGap = null;
    this.excluded = { idle: 0, background: 0, reconnecting: 0, unknown: 0 };
  }

  configure(atMs: number, mode: FramePacingMode, negotiatedFps: number | null): void {
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs || !isMode(mode)) return;
    const nextActiveFps =
      mode === "active" && typeof negotiatedFps === "number" && Number.isFinite(negotiatedFps) && negotiatedFps > 0 ? negotiatedFps : null;
    const nextMode: FramePacingMode = mode === "active" ? (nextActiveFps === null ? "unknown" : "active") : mode;

    if (this.mode === "active" && nextMode === "active" && nextActiveFps === this.activeFps) {
      this.clockMs = atMs;
      return;
    }

    if (this.mode === "active" && this.lastFrameAt !== null && this.thresholdMs !== null) {
      const gap = atMs - this.lastFrameAt;
      if (gap > this.thresholdMs) {
        this.closedFreezes += 1;
        this.closedFrozenMs = addDuration(this.closedFrozenMs, gap - this.thresholdMs);
        this.hasClosedEvidence = true;
      }
    }
    if (nextMode !== "active" && (!this.configured || this.mode !== nextMode)) {
      this.excluded[nextMode] += 1;
    }
    this.mode = nextMode;
    this.activeFps = nextActiveFps;
    this.thresholdMs = nextActiveFps === null ? null : thresholdFor(nextActiveFps);
    this.clockMs = atMs;
    this.configured = true;
    this.lastFrameAt = null;
  }

  frame(atMs: number): void {
    const threshold = this.thresholdMs;
    if (this.mode !== "active" || threshold === null) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    const previous = this.lastFrameAt;
    if (previous === null) {
      this.lastFrameAt = atMs;
      this.clockMs = atMs;
      return;
    }
    if (atMs <= previous) return;
    const gap = atMs - previous;
    this.lastFrameAt = atMs;
    this.clockMs = atMs;
    this.recordSample(gap);
    this.hasClosedEvidence = true;
    if (gap > threshold) {
      this.closedFreezes += 1;
      this.closedFrozenMs = addDuration(this.closedFrozenMs, gap - threshold);
      this.lastRecoveredGap = gap;
    }
  }

  snapshot(nowMs: number): FramePacingSnapshot {
    const intervalSamples = this.samples.length;
    let p95Ms: number | null = null;
    let p99Ms: number | null = null;
    if (intervalSamples > 0) {
      const values = [...this.samples].sort((left, right) => left - right);
      p95Ms = nearestRank(values, 95);
      p99Ms = nearestRank(values, 99);
    }

    if (Number.isFinite(nowMs) && nowMs >= 0 && nowMs > this.clockMs) {
      this.clockMs = nowMs;
    }

    let openFreeze = false;
    let openExcess = 0;
    if (this.mode === "active" && this.lastFrameAt !== null && this.thresholdMs !== null) {
      const gap = this.clockMs - this.lastFrameAt;
      if (gap > this.thresholdMs) {
        openFreeze = true;
        openExcess = gap - this.thresholdMs;
      }
    }

    const hasEvidence = this.hasClosedEvidence || openFreeze;
    const freezeCount = hasEvidence ? this.closedFreezes + (openFreeze ? 1 : 0) : null;
    const frozenMs = hasEvidence ? addDuration(this.closedFrozenMs, openExcess) : null;
    const ongoingMs =
      hasEvidence && this.mode === "active" && this.lastFrameAt !== null ? (openFreeze ? openExcess : 0) : null;

    return {
      source: this.source,
      mode: this.mode,
      thresholdMs: this.thresholdMs,
      intervalSamples,
      p95Ms,
      p99Ms,
      freezeCount,
      frozenMs,
      ongoingMs,
      lastRecoveredGapMs: this.lastRecoveredGap,
      excluded: {
        idle: this.excluded.idle,
        background: this.excluded.background,
        reconnecting: this.excluded.reconnecting,
        unknown: this.excluded.unknown,
      },
    };
  }

  reset(): void {
    this.mode = "unknown";
    this.activeFps = null;
    this.thresholdMs = null;
    this.clockMs = 0;
    this.configured = false;
    this.lastFrameAt = null;
    this.samples = [];
    this.sampleIndex = 0;
    this.closedFreezes = 0;
    this.closedFrozenMs = 0;
    this.hasClosedEvidence = false;
    this.lastRecoveredGap = null;
    this.excluded = { idle: 0, background: 0, reconnecting: 0, unknown: 0 };
  }

  private recordSample(ms: number): void {
    if (this.samples.length < this.capacity) {
      this.samples.push(ms);
      return;
    }
    this.samples[this.sampleIndex] = ms;
    this.sampleIndex = (this.sampleIndex + 1) % this.capacity;
  }
}

type FramePacingWindowVisibility = "visible" | "background" | "reconnecting";

// Coordinates the two independent, source-isolated FramePacing instances for a
// single local window. Generations, sequences, stream IDs, and timestamps on
// public calls are untrusted local input.
export class FramePacingWindow {
  private readonly presentation: FramePacing;
  private readonly reception: FramePacing;
  private generation: number | null;
  private clockMs: number;
  private visibilityState: FramePacingWindowVisibility;
  private evidenceExpiresAt: number | null;
  private lastActivitySequence: number | null;
  private lastFrameSequencePresent: number | null;
  private lastFrameSequenceReceive: number | null;

  constructor(capacity: number = 600) {
    this.presentation = new FramePacing("present-callback", capacity);
    this.reception = new FramePacing("receive", capacity);
    this.generation = null;
    this.clockMs = 0;
    this.visibilityState = "visible";
    this.evidenceExpiresAt = null;
    this.lastActivitySequence = null;
    this.lastFrameSequencePresent = null;
    this.lastFrameSequenceReceive = null;
  }

  begin(atMs: number, generation: number): void {
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (!Number.isSafeInteger(generation) || generation <= 0) return;
    if (this.generation !== null && generation <= this.generation) return;
    this.generation = generation;
    this.clockMs = atMs;
    this.visibilityState = "visible";
    this.evidenceExpiresAt = null;
    this.lastActivitySequence = null;
    this.lastFrameSequencePresent = null;
    this.lastFrameSequenceReceive = null;
    this.presentation.reset();
    this.reception.reset();
  }

  visibility(atMs: number, generation: number, state: FramePacingWindowVisibility): void {
    if (generation !== this.generation || this.generation === null) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (state !== "visible" && state !== "background" && state !== "reconnecting") return;
    this.advance(atMs);
    if (state === "visible") {
      if (this.visibilityState === "visible") return;
      this.visibilityState = "visible";
      this.evidenceExpiresAt = null;
      this.presentation.configure(atMs, "unknown", null);
      this.reception.configure(atMs, "unknown", null);
      return;
    }
    this.visibilityState = state;
    this.evidenceExpiresAt = null;
    this.presentation.configure(atMs, state, null);
    this.reception.configure(atMs, state, null);
  }

  activity(
    atMs: number,
    generation: number,
    evidence: { sequence: number; mode: "active" | "idle" | "unknown"; appliedFps: number | null; validForMs: number },
  ): void {
    if (generation !== this.generation || this.generation === null) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (evidence === null || typeof evidence !== "object") return;
    const { sequence, mode, appliedFps, validForMs } = evidence;
    if (!Number.isSafeInteger(sequence) || sequence <= 0) return;
    if (this.lastActivitySequence !== null && sequence <= this.lastActivitySequence) return;
    if (mode !== "active" && mode !== "idle" && mode !== "unknown") return;
    if (typeof validForMs !== "number" || !Number.isFinite(validForMs) || validForMs <= 0 || validForMs > 5000) return;
    const validAppliedFps =
      appliedFps === null ||
      (typeof appliedFps === "number" && Number.isInteger(appliedFps) && appliedFps >= 1 && appliedFps <= 240);
    let effectiveMode: FramePacingMode = mode;
    let applied: number | null = null;
    if (mode === "active") {
      if (validAppliedFps && appliedFps !== null) {
        applied = appliedFps;
      } else {
        effectiveMode = "unknown";
      }
    } else if (!validAppliedFps) {
      return;
    }
    const expiresAt = atMs + validForMs;
    if (!Number.isFinite(expiresAt)) return;

    this.advance(atMs);
    this.lastActivitySequence = sequence;
    if (this.visibilityState !== "visible") return;
    this.evidenceExpiresAt = expiresAt;
    this.presentation.configure(atMs, effectiveMode, applied);
    this.reception.configure(atMs, effectiveMode, applied);
  }

  frame(atMs: number, generation: number, source: FramePacingSource, stream: number, frameSequence: number): void {
    if (generation !== this.generation || this.generation === null) return;
    if (source !== "present-callback" && source !== "receive") return;
    if (stream !== 0) return;
    if (!Number.isFinite(atMs) || atMs < 0) return;
    if (atMs < this.clockMs) return;
    if (!Number.isSafeInteger(frameSequence) || frameSequence <= 0) return;
    const lastSequence = source === "present-callback" ? this.lastFrameSequencePresent : this.lastFrameSequenceReceive;
    if (lastSequence !== null && frameSequence <= lastSequence) return;
    if (source === "present-callback") {
      this.lastFrameSequencePresent = frameSequence;
    } else {
      this.lastFrameSequenceReceive = frameSequence;
    }
    this.advance(atMs);
    if (source === "present-callback") {
      this.presentation.frame(atMs);
    } else {
      this.reception.frame(atMs);
    }
  }

  snapshot(atMs: number): { generation: number | null; presentation: FramePacingSnapshot; reception: FramePacingSnapshot } {
    if (Number.isFinite(atMs) && atMs >= 0 && atMs >= this.clockMs) {
      this.advance(atMs);
    }
    const now = this.clockMs;
    return {
      generation: this.generation,
      presentation: this.presentation.snapshot(now),
      reception: this.reception.snapshot(now),
    };
  }

  // Clears every accumulated pacing observation and admission sequence for a
  // new host pipeline epoch, keeping the local generation, clock, and
  // visibility state.
  resetForHostEpoch(atMs: number, generation: number): void {
    if (generation !== this.generation || this.generation === null) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    this.evidenceExpiresAt = null;
    this.lastActivitySequence = null;
    this.lastFrameSequencePresent = null;
    this.lastFrameSequenceReceive = null;
    this.presentation.reset();
    this.reception.reset();
    if (atMs > this.clockMs) this.clockMs = atMs;
    const hiddenState = this.visibilityState;
    if (hiddenState === "background" || hiddenState === "reconnecting") {
      this.presentation.configure(atMs, hiddenState, null);
      this.reception.configure(atMs, hiddenState, null);
    }
  }

  private advance(atMs: number): void {
    if (this.generation !== null && this.evidenceExpiresAt !== null && atMs >= this.evidenceExpiresAt) {
      this.expireAt(this.evidenceExpiresAt);
    }
    if (atMs > this.clockMs) this.clockMs = atMs;
  }

  private expireAt(deadlineMs: number): void {
    this.evidenceExpiresAt = null;
    if (deadlineMs > this.clockMs) this.clockMs = deadlineMs;
    this.presentation.configure(deadlineMs, "unknown", null);
    this.reception.configure(deadlineMs, "unknown", null);
  }
}

export type FramePacingPulseEvidence = {
  version: 1;
  epoch: number;
  sequence: number;
  firstSeq: number;
  mode: "active" | "idle" | "unknown";
  appliedFps: number | null;
  remainingMs: number;
};

export type FramePacingReceiverSnapshot = {
  generation: number | null;
  presentation: FramePacingSnapshot;
  reception: FramePacingSnapshot;
};

const U32_MAX = 0xffff_ffff;
const U32_HALF = 0x8000_0000;

function isU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= U32_MAX;
}

function isPositiveU32(value: unknown): value is number {
  return isU32(value) && value >= 1;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// Admissions from the remote primary pipeline are validated against the host
// epoch, heartbeat sequence, frame boundary, and applied FPS before reaching
// the local FramePacingWindow. Wire frame sequences are converted to local
// positive, strictly increasing, per-source counters.
export class FramePacingReceiver {
  private readonly window: FramePacingWindow;
  private localEpoch: number | null;
  private clockMs: number;
  private visibilityState: FramePacingWindowVisibility;
  private hostEpoch: number | null;
  private epochFirstSeq: number | null;
  private epochAppliedFps: number | null;
  private lastHeartbeatSequence: number | null;
  private lastPresentWireSeq: number | null;
  private lastReceiveWireSeq: number | null;
  private nextPresentSequence: number;
  private nextReceiveSequence: number;

  constructor(capacity: number = 600) {
    this.window = new FramePacingWindow(capacity);
    this.localEpoch = null;
    this.clockMs = 0;
    this.visibilityState = "visible";
    this.hostEpoch = null;
    this.epochFirstSeq = null;
    this.epochAppliedFps = null;
    this.lastHeartbeatSequence = null;
    this.lastPresentWireSeq = null;
    this.lastReceiveWireSeq = null;
    this.nextPresentSequence = 1;
    this.nextReceiveSequence = 1;
  }

  begin(atMs: number, localEpoch: number): void {
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (!Number.isSafeInteger(localEpoch) || localEpoch <= 0) return;
    if (this.localEpoch !== null && localEpoch <= this.localEpoch) return;
    this.window.begin(atMs, localEpoch);
    this.localEpoch = localEpoch;
    this.clockMs = atMs;
    this.visibilityState = "visible";
    this.hostEpoch = null;
    this.epochFirstSeq = null;
    this.epochAppliedFps = null;
    this.lastHeartbeatSequence = null;
    this.lastPresentWireSeq = null;
    this.lastReceiveWireSeq = null;
    this.nextPresentSequence = 1;
    this.nextReceiveSequence = 1;
  }

  visibility(atMs: number, localEpoch: number, state: FramePacingWindowVisibility): void {
    const currentLocalEpoch = this.localEpoch;
    if (currentLocalEpoch === null || localEpoch !== currentLocalEpoch) return;
    if (state !== "visible" && state !== "background" && state !== "reconnecting") return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (this.visibilityState === "reconnecting") {
      // Reconnecting is only cleared by a new local epoch.
      this.window.snapshot(atMs);
      this.clockMs = atMs;
      return;
    }
    this.window.visibility(atMs, currentLocalEpoch, state);
    this.visibilityState = state;
    this.clockMs = atMs;
  }

  pulse(atMs: number, localEpoch: number, evidence: FramePacingPulseEvidence, ageMs: number): void {
    const currentLocalEpoch = this.localEpoch;
    if (currentLocalEpoch === null || localEpoch !== currentLocalEpoch) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (typeof ageMs !== "number" || !Number.isFinite(ageMs) || ageMs < 0) return;
    const raw: unknown = evidence;
    if (raw === null || typeof raw !== "object") return;
    const fields = raw as Record<string, unknown>;
    const version = fields["version"];
    const epoch = fields["epoch"];
    const sequence = fields["sequence"];
    const firstSeq = fields["firstSeq"];
    const mode = fields["mode"];
    const appliedFps = fields["appliedFps"];
    const remainingMs = fields["remainingMs"];
    if (version !== 1) return;
    if (!isPositiveU32(epoch) || !isPositiveU32(sequence) || !isU32(firstSeq)) return;
    if (mode !== "active" && mode !== "idle" && mode !== "unknown") return;
    if (mode === "unknown") {
      if (appliedFps !== null) return;
    } else if (!isIntInRange(appliedFps, 1, 120)) {
      return;
    }
    if (!isIntInRange(remainingMs, 1, 5000)) return;
    const numericFps: number | null = mode === "unknown" ? null : (appliedFps as number);

    const currentEpoch = this.hostEpoch;
    let newEpoch = false;
    if (currentEpoch === null || epoch > currentEpoch) {
      newEpoch = true;
    } else if (epoch < currentEpoch) {
      return;
    } else {
      if (this.lastHeartbeatSequence !== null && sequence <= this.lastHeartbeatSequence) return;
      if (firstSeq !== this.epochFirstSeq) return;
      if (numericFps !== null && this.epochAppliedFps !== null && numericFps !== this.epochAppliedFps) return;
    }

    const ttl = remainingMs - ageMs;
    const usableTtl = ttl > 0 && Number.isFinite(atMs + ttl);

    if (newEpoch) {
      this.hostEpoch = epoch;
      this.epochFirstSeq = firstSeq;
      this.epochAppliedFps = numericFps;
      this.lastHeartbeatSequence = sequence;
      this.lastPresentWireSeq = null;
      this.lastReceiveWireSeq = null;
      this.nextPresentSequence = 1;
      this.nextReceiveSequence = 1;
      this.window.resetForHostEpoch(atMs, currentLocalEpoch);
      if (usableTtl) {
        this.window.activity(atMs, currentLocalEpoch, {
          sequence,
          mode,
          appliedFps: numericFps,
          validForMs: ttl,
        });
      }
      this.clockMs = atMs;
      return;
    }

    this.lastHeartbeatSequence = sequence;
    if (numericFps !== null && this.epochAppliedFps === null) {
      this.epochAppliedFps = numericFps;
    }
    if (usableTtl) {
      this.window.activity(atMs, currentLocalEpoch, {
        sequence,
        mode,
        appliedFps: numericFps,
        validForMs: ttl,
      });
    } else {
      this.window.snapshot(atMs);
    }
    this.clockMs = atMs;
  }

  frame(atMs: number, localEpoch: number, source: FramePacingSource, stream: number, wireSeq: number): void {
    const currentLocalEpoch = this.localEpoch;
    if (currentLocalEpoch === null || localEpoch !== currentLocalEpoch) return;
    if (!Number.isFinite(atMs) || atMs < 0 || atMs < this.clockMs) return;
    if (source !== "present-callback" && source !== "receive") return;
    if (stream !== 0) return;
    if (!isU32(wireSeq)) return;
    const firstSeq = this.epochFirstSeq;
    if (this.hostEpoch === null || firstSeq === null) return;
    if (((wireSeq - firstSeq) >>> 0) >= U32_HALF) return;
    const lastWireSeq = source === "present-callback" ? this.lastPresentWireSeq : this.lastReceiveWireSeq;
    if (lastWireSeq !== null) {
      const distance = (wireSeq - lastWireSeq) >>> 0;
      if (distance === 0 || distance >= U32_HALF) return;
    }
    const localSequence = source === "present-callback" ? this.nextPresentSequence : this.nextReceiveSequence;
    this.window.frame(atMs, currentLocalEpoch, source, 0, localSequence);
    if (source === "present-callback") {
      this.nextPresentSequence = localSequence + 1;
      this.lastPresentWireSeq = wireSeq;
    } else {
      this.nextReceiveSequence = localSequence + 1;
      this.lastReceiveWireSeq = wireSeq;
    }
    this.clockMs = atMs;
  }

  snapshot(atMs: number): FramePacingReceiverSnapshot {
    if (Number.isFinite(atMs) && atMs >= 0 && atMs >= this.clockMs) {
      this.clockMs = atMs;
      return this.window.snapshot(atMs);
    }
    return this.window.snapshot(this.clockMs);
  }
}
