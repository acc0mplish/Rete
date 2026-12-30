/** Pure synthetic support-session state. No permission, OS, or network side effects. */
export type SupportPhase = "unbound" | "present" | "ending" | "ended";
export type EndpointState = "present" | "ending" | "ended";
export interface SupportIdentity { // actual desktop binding identity
  readonly id: string; readonly kind: "desktop"; readonly server: string;
  readonly code: string; readonly hostKey: string; readonly sid: number;
  readonly transportEpoch: number | null;
}
export interface SupportBinding { readonly identity: SupportIdentity; readonly epoch: number }
export interface SupportStopToken {
  readonly id: string; readonly bindingEpoch: number; readonly identity: SupportIdentity;
}
export interface SupportReceipts {
  readonly client: string | null; readonly host: string | null;
  readonly grants: Readonly<Record<string, string>>;
  readonly powerHolds: Readonly<Record<string, string>>;
}
export interface SupportStop extends SupportStopToken {
  readonly state: "pending" | "ended";
  readonly endpoints: Readonly<{ client: EndpointState; host: EndpointState }>;
  readonly pending: readonly string[];
  readonly receipts: SupportReceipts;
}
export interface SupportStateSnapshot {
  readonly phase: SupportPhase;
  readonly binding: SupportBinding | null;
  readonly hostPresence: "present" | "absent";
  readonly reentryAllowed: boolean;
  readonly temporaryGrants: readonly string[];
  readonly powerHolds: readonly string[];
  readonly stop: SupportStop | null;
}
export type ReceiptRejection =
  | "unknown-stop" | "stale" | "not-ending" | "invalid-receipt"
  | "unknown-grant" | "unknown-hold" | "conflict";
export type ReceiptResult =
  | { readonly accepted: true; readonly changed: boolean }
  | { readonly accepted: false; readonly reason: ReceiptRejection };
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const sameIdentity = (a: SupportIdentity | null, b: SupportIdentity | null) =>
  !!a && !!b && a.id === b.id && a.kind === b.kind && a.server === b.server &&
  a.code === b.code && a.hostKey === b.hostKey && a.sid === b.sid && a.transportEpoch === b.transportEpoch;
export function supportIdentity(target: unknown): SupportIdentity | null {
  if (!target || typeof target !== "object") return null;
  const source = target as Record<string, unknown>;
  if (source.kind !== "desktop" || !nonEmpty(source.id) || !nonEmpty(source.server) ||
      !nonEmpty(source.code) || !nonEmpty(source.hostKey)) return null;
  const { sid, transportEpoch } = source;
  if (!Number.isSafeInteger(sid) || (sid as number) < 0) return null;
  if (transportEpoch !== undefined && transportEpoch !== null &&
      (!Number.isSafeInteger(transportEpoch) || (transportEpoch as number) < 0)) return null;
  return Object.freeze({
    id: source.id, kind: "desktop", server: source.server, code: source.code,
    hostKey: source.hostKey, sid: sid as number,
    transportEpoch: typeof transportEpoch === "number" ? transportEpoch : null,
  });
}
type MutableStop = {
  id: string; bindingEpoch: number; identity: SupportIdentity;
  client: string | null; host: string | null; grants: string[]; powerHolds: string[];
  grantReceipts: Record<string, string>; holdReceipts: Record<string, string>; ended: boolean;
};
let nextStopId = 0;
export function createSupportSessionState(options: { readonly createStopId?: () => string } = {}) {
  let source: object | null = null;
  let identity: SupportIdentity | null = null;
  let epoch = 0;
  let phase: SupportPhase = "unbound";
  let drainOwner: SupportBinding | null = null;
  let grants: string[] = [];
  let powerHolds: string[] = [];
  let stop: MutableStop | null = null;
  const listeners = new Set<() => void>();
  function pendingFor(s: MutableStop) {
    const pending: string[] = [];
    if (s.client === null) pending.push("client");
    if (s.host === null) pending.push("host");
    for (const id of s.grants) if (!Object.hasOwn(s.grantReceipts, id)) pending.push("grant:" + id);
    for (const id of s.powerHolds) if (!Object.hasOwn(s.holdReceipts, id)) pending.push("powerHold:" + id);
    return pending;
  }
  function stopView(): SupportStop | null {
    if (!stop) return null;
    return Object.freeze({
      id: stop.id, bindingEpoch: stop.bindingEpoch, identity: stop.identity,
      state: stop.ended ? "ended" : "pending",
      endpoints: Object.freeze({
        client: stop.client === null ? "ending" : "ended",
        host: stop.host === null ? "ending" : "ended",
      }),
      pending: Object.freeze(pendingFor(stop)),
      receipts: Object.freeze({
        client: stop.client, host: stop.host,
        grants: Object.freeze({ ...stop.grantReceipts }),
        powerHolds: Object.freeze({ ...stop.holdReceipts }),
      }),
    });
  }
  function build(): SupportStateSnapshot {
    const bound = identity !== null && source !== null;
    const hostStopped = stop?.bindingEpoch === epoch && stop.host !== null;
    return Object.freeze({
      phase, binding: bound && identity ? Object.freeze({ identity, epoch }) : null,
      hostPresence: bound && !hostStopped ? "present" : "absent",
      reentryAllowed: phase === "present" && bound && stop === null,
      temporaryGrants: Object.freeze([...grants]), powerHolds: Object.freeze([...powerHolds]),
      stop: stopView(),
    });
  }
  let current = build();
  function publish() {
    current = build();
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* observers cannot interrupt state transitions */ }
    }
  }
  function bind(nextSource: object | null, nextIdentity: SupportIdentity | null) {
    const normalized = nextSource && nextIdentity ? Object.freeze({ ...nextIdentity }) : null;
    if (source === nextSource && (identity === normalized || sameIdentity(identity, normalized))) return false;
    // Pin cleanup only. Presence and epoch always follow the observed binding.
    if (phase === "present" && (grants.length || powerHolds.length)) {
      drainOwner = current.binding;
      phase = "ending";
    }
    source = nextSource; identity = normalized; epoch++;
    if (phase === "present" || phase === "unbound") phase = normalized ? "present" : "unbound";
    publish();
    return true;
  }
  function add(id: string, list: "grant" | "hold") {
    if (phase !== "present" || !identity || !nonEmpty(id)) return false;
    if (grants.includes(id) || powerHolds.includes(id)) return false;
    if (list === "grant") grants = [...grants, id]; else powerHolds = [...powerHolds, id];
    publish();
    return true;
  }
  function requestStop(): SupportStop | null {
    if (stop) return stopView();
    const owner = drainOwner ?? current.binding;
    if (!owner || (!drainOwner && phase !== "present")) return null;
    const id = options.createStopId ? options.createStopId() : "support-stop-" + ++nextStopId;
    if (stop) return stopView();
    if (!nonEmpty(id) || owner.epoch !== (drainOwner ?? current.binding)?.epoch) return null;
    stop = {
      id, bindingEpoch: owner.epoch, identity: owner.identity,
      client: null, host: null, grants: [...grants], powerHolds: [...powerHolds],
      grantReceipts: Object.create(null), holdReceipts: Object.create(null), ended: false,
    };
    phase = "ending";
    publish();
    return stopView();
  }
  const canStopEndpoints = () => drainOwner !== null || supportStopIsCurrent(current);
  function accept(token: SupportStopToken | null | undefined, kind: "client" | "host" | "grant" | "hold",
    itemId: string | undefined, receipt: unknown): ReceiptResult {
    const found = stop;
    if (!found || !token || token.id !== found.id) return { accepted: false, reason: "unknown-stop" };
    if (token.bindingEpoch !== found.bindingEpoch || !sameIdentity(token.identity, found.identity) ||
        ((kind === "client" || kind === "host") && !canStopEndpoints())) return { accepted: false, reason: "stale" };
    if (!nonEmpty(receipt)) return { accepted: false, reason: "invalid-receipt" };
    let existing: string | null = null;
    let apply: () => void;
    if (kind === "client") { existing = found.client; apply = () => { found.client = receipt; }; }
    else if (kind === "host") { existing = found.host; apply = () => { found.host = receipt; }; }
    else if (kind === "grant") {
      if (!itemId || !found.grants.includes(itemId)) return { accepted: false, reason: "unknown-grant" };
      existing = Object.hasOwn(found.grantReceipts, itemId) ? found.grantReceipts[itemId] : null;
      apply = () => { found.grantReceipts[itemId] = receipt; grants = grants.filter(id => id !== itemId); };
    } else {
      if (!itemId || !found.powerHolds.includes(itemId)) return { accepted: false, reason: "unknown-hold" };
      existing = Object.hasOwn(found.holdReceipts, itemId) ? found.holdReceipts[itemId] : null;
      apply = () => { found.holdReceipts[itemId] = receipt; powerHolds = powerHolds.filter(id => id !== itemId); };
    }
    if (existing !== null) return existing === receipt ? { accepted: true, changed: false } : { accepted: false, reason: "conflict" };
    if (phase !== "ending" || found.ended) return { accepted: false, reason: "not-ending" };
    apply();
    if (pendingFor(found).length === 0) { found.ended = true; phase = "ended"; }
    publish();
    return { accepted: true, changed: true };
  }
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    bind, addGrant: (id: string) => add(id, "grant"), addPowerHold: (id: string) => add(id, "hold"),
    requestStop, canStopEndpoints,
    receiveClientStop: (token: SupportStopToken, receipt: string) => accept(token, "client", undefined, receipt),
    receiveHostStop: (token: SupportStopToken, receipt: string) => accept(token, "host", undefined, receipt),
    receiveGrantRelease: (token: SupportStopToken, grantId: string, receipt: string) =>
      accept(token, "grant", grantId, receipt),
    receivePowerHoldRelease: (token: SupportStopToken, holdId: string, receipt: string) =>
      accept(token, "hold", holdId, receipt),
  };
}
export type SupportSessionState = ReturnType<typeof createSupportSessionState>;
export function supportStopIsCurrent(state: SupportStateSnapshot) {
  const s = state.stop, b = state.binding;
  return !!s && !!b && s.bindingEpoch === b.epoch && sameIdentity(s.identity, b.identity);
}
