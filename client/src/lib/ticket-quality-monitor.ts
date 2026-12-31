import type { RemoteSession } from "./session.ts";

export type TicketQualityScope = {
  ticketId: string;
  version: number;
  ownerId: string;
  site: string;
  sessionId: string;
};

type Session = Pick<RemoteSession, "id" | "state" | "mode" | "sid" | "transportEpoch"
  | "qualityConnection" | "qualityEvidence" | "stats" | "subscribe">
  & { subscribePresentation(listener: () => void): () => void };
type Authority = { getSnapshot(): boolean; subscribe(listener: () => void): () => void };
type Target = { codec: string; fps: number } | null;
type Entry = TicketQualityScope & {
  observedAt: number;
  codec: string;
  fps: number;
  rttMs: number;
  width: number;
  height: number;
  lossPermille: null;
  target: Target;
};
type Options = {
  session: Session;
  scope: TicketQualityScope;
  authority: Authority;
  publisher: {
    publish(entry: Entry): boolean;
    withdraw(scope: TicketQualityScope): boolean;
  };
  onRetire?: () => void;
};

function validCodec(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function validFps(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function rounded(value: unknown, min: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const next = Math.round(value);
  return Number.isSafeInteger(next) && next >= min ? next : null;
}

function targetOf(evidence: Session["qualityEvidence"]): Target {
  const { requestedCodec, requestedFps } = evidence;
  return validCodec(requestedCodec) && validFps(requestedFps)
    ? { codec: requestedCodec, fps: requestedFps } : null;
}

function sameTarget(a: Target, b: Target): boolean {
  return a === b || (a !== null && b !== null && a.codec === b.codec && a.fps === b.fps);
}

export function createTicketQualityMonitor(options: Options): { dispose(): void } {
  const { session, authority, publisher } = options;
  const scope: TicketQualityScope = Object.freeze({
    ticketId: options.scope.ticketId,
    version: options.scope.version,
    ownerId: options.scope.ownerId,
    site: options.scope.site,
    sessionId: options.scope.sessionId,
  });
  const inert = { dispose() {} };
  const releases: (() => void)[] = [];
  let active = true;
  let published = false;
  let sid: number | null;
  let epoch: number | undefined;
  let connection: number | null;
  let publishedTarget: Target = null;
  let retired = false;
  let publishing = 0;

  const notifyRetire = () => {
    if (retired) return;
    retired = true;
    try { options.onRetire?.(); } catch { /* Retire callback failures are ignored. */ }
  };
  const release = () => {
    for (const off of releases.splice(0).reverse()) {
      try { off(); } catch { /* Continue releasing independent subscriptions. */ }
    }
  };
  const retire = (withdraw: boolean) => {
    if (!active) return;
    const shouldWithdraw = withdraw && published;
    active = false;
    published = false;
    publishedTarget = null;
    release();
    if (shouldWithdraw) {
      try { publisher.withdraw(scope); } catch { /* Withdrawal is best effort during teardown. */ }
    }
    if (publishing === 0) notifyRetire();
  };
  const withdrawSample = () => {
    if (!published) {
      publishedTarget = null;
      return;
    }
    published = false;
    publishedTarget = null;
    try { publisher.withdraw(scope); } catch { /* Withdrawal is best effort. */ }
  };
  const allowed = () => {
    try { return authority.getSnapshot() === true; } catch { return false; }
  };
  const stillPinned = () => {
    try {
      return session.id === scope.sessionId && session.state === "live" && session.mode === "desktop"
        && session.sid === sid && session.transportEpoch === epoch && session.qualityConnection === connection;
    } catch {
      return false;
    }
  };
  const currentSample = (): Entry | null => {
    const evidence = session.qualityEvidence;
    if (evidence.videoMode !== "active") return null;
    const target = targetOf(evidence);
    const fps = rounded(evidence.presentedFps, 0);
    if (fps === null || !validCodec(evidence.encoderCodec)) return null;
    const rttMs = rounded(session.stats.rttMs, 0);
    const width = rounded(session.stats.width, 1);
    const height = rounded(session.stats.height, 1);
    if (rttMs === null || width === null || height === null) return null;
    return {
      ...scope,
      observedAt: Date.now(),
      codec: evidence.encoderCodec,
      fps,
      rttMs,
      width,
      height,
      lossPermille: null,
      target,
    };
  };

  try {
    if (session.id !== scope.sessionId || session.state !== "live" || session.mode !== "desktop") {
      notifyRetire();
      return inert;
    }
    sid = session.sid;
    epoch = session.transportEpoch;
    connection = session.qualityConnection;
    if (sid == null || epoch == null || connection == null) {
      notifyRetire();
      return inert;
    }
  } catch {
    notifyRetire();
    return inert;
  }

  const check = () => {
    if (!active) return;
    if (!stillPinned()) { retire(true); return; }
    if (!published) return;
    let sample: Entry | null = null;
    try {
      if (allowed()) sample = currentSample();
    } catch {
      sample = null;
    }
    if (sample === null || !sameTarget(sample.target, publishedTarget)) withdrawSample();
  };
  const present = () => {
    if (!active) return;
    if (!stillPinned()) { retire(true); return; }
    let sample: Entry | null = null;
    try {
      if (allowed()) sample = currentSample();
    } catch {
      sample = null;
    }
    if (sample === null) { withdrawSample(); return; }
    if (published && !sameTarget(sample.target, publishedTarget)) withdrawSample();
    let accepted = false;
    publishing += 1;
    try {
      accepted = publisher.publish(sample) === true;
    } catch {
      publishing -= 1;
      withdrawSample();
      if (!active && publishing === 0) notifyRetire();
      return;
    }
    publishing -= 1;
    if (!active) {
      if (accepted) {
        try { publisher.withdraw(scope); } catch { /* Late withdrawal is best effort. */ }
      }
      if (publishing === 0) notifyRetire();
      return;
    }
    if (!accepted) { withdrawSample(); return; }
    published = true;
    publishedTarget = sample.target;
  };
  const add = (subscribe: () => () => void) => {
    const off = subscribe();
    if (typeof off !== "function") throw new Error("Missing unsubscribe");
    if (!active) {
      try { off(); } catch { /* Ignore late cleanup failure. */ }
      return;
    }
    releases.push(off);
  };
  try {
    add(() => session.subscribe(check));
    add(() => authority.subscribe(check));
    add(() => session.subscribePresentation(present));
  } catch {
    retire(true);
    return inert;
  }
  check();
  return { dispose: () => retire(true) };
}
