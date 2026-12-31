export type IncidentSource = "api" | "database" | "worker" | "collector" | "relay" | "device";
export type IncidentState = "open" | "acknowledged" | "resolved";
export type IncidentRoute = "primary" | "fallback";
export type IncidentAttemptStatus = "delivered" | "failed" | "pending" | "unknown";

export interface IncidentRecovery {
  readonly kind: "device-streak" | "monitor-streak" | "confirmed";
  readonly checkedAt: number;
}

export interface IncidentAttempt {
  readonly route: IncidentRoute;
  readonly attempt: number;
  readonly at: number;
  readonly status: IncidentAttemptStatus;
}

export interface IncidentRead {
  readonly id: string;
  readonly source: IncidentSource;
  readonly state: IncidentState;
  readonly assignee: string | null;
  readonly openedAt: number;
  readonly attempts: readonly IncidentAttempt[];
  readonly recovery?: IncidentRecovery;
}

/** Trusted caller binds each successful read to the authority key at request time.
 * The key must change across sign-ins, identity changes, or grant changes.
 */
export interface AuthorizedIncidentRead {
  readonly authorityKey: string;
  readonly incident: IncidentRead;
}

export interface IncidentDeliveryInput {
  readonly authorityKey: string | null;
  readonly incidentId: string | null;
  readonly read: AuthorizedIncidentRead | null;
}

export interface IncidentDeliveryObservation {
  readonly incidentId: string;
  readonly read: AuthorizedIncidentRead | null;
}

export interface VisibleIncidentDelivery extends IncidentDeliveryModel {
  readonly incidentId: string;
}

export interface IncidentDeliveryModel {
  readonly source: IncidentSource;
  readonly state: IncidentState;
  readonly assigned: boolean;
  readonly openedAt: number;
  readonly current: IncidentAttempt | null;
  readonly routes: Readonly<Record<IncidentRoute, readonly IncidentAttempt[]>>;
  readonly recovery?: IncidentRecovery;
}

function timestamp(value: number) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

export function projectIncidentDelivery({
  authorityKey, incidentId, read,
}: IncidentDeliveryInput): IncidentDeliveryModel | null {
  if (typeof authorityKey !== "string" || !authorityKey || !read || read.authorityKey !== authorityKey ||
      typeof incidentId !== "string" || !incidentId || incidentId.length > 64 || /[^A-Za-z0-9_-]/.test(incidentId) ||
      read.incident?.id !== incidentId) return null;

  const { source, state, assignee, openedAt, attempts } = read.incident;
  if (!["api", "database", "worker", "collector", "relay", "device"].includes(source) ||
      !["open", "acknowledged", "resolved"].includes(state) ||
      !(assignee === null || typeof assignee === "string" && assignee.length > 0) ||
      !timestamp(openedAt) || !Array.isArray(attempts)) return null;

  let recovery: IncidentRecovery | undefined;
  if ("recovery" in read.incident) {
    const proof = read.incident.recovery;
    if (state !== "resolved" || !Object.hasOwn(read.incident, "recovery") ||
        !proof || typeof proof !== "object" || Array.isArray(proof) ||
        Reflect.ownKeys(proof).length !== 2 ||
        !Object.hasOwn(proof, "kind") || !Object.hasOwn(proof, "checkedAt")) return null;
    const { kind, checkedAt } = proof;
    const matchesSource = source === "device"
      ? kind === "device-streak"
      : kind === "monitor-streak" || kind === "confirmed";
    if (!matchesSource || !timestamp(checkedAt) || checkedAt < openedAt) return null;
    recovery = { kind, checkedAt };
  }

  const routes: Record<IncidentRoute, IncidentAttempt[]> = { primary: [], fallback: [] };
  let current: IncidentAttempt | null = null;
  for (const entry of attempts as readonly IncidentAttempt[]) {
    if (!entry) return null;
    const { route, attempt, at, status } = entry;
    if ((route !== "primary" && route !== "fallback") ||
        !Number.isSafeInteger(attempt) || attempt < 1 ||
        !timestamp(at) || at < openedAt ||
        !["delivered", "failed", "pending", "unknown"].includes(status)) return null;
    const projected = { route, attempt, at, status };
    routes[route].push(projected);
    // The outbox returns equal timestamps in insertion order.
    if (!current || at >= current.at) current = projected;
  }

  for (const route of ["primary", "fallback"] as const) {
    const entries = routes[route];
    entries.sort((left, right) => left.attempt - right.attempt);
    if (entries.some((entry, index) => entry.attempt === entries[index - 1]?.attempt)) return null;
  }

  return { source, state, assigned: assignee !== null, openedAt, current, routes,
    ...(recovery && { recovery }) };
}

/** Projects per-incident observations for one authority key. Duplicate observations for
 * the same incident are omitted so two different reads cannot be shown as one incident.
 */
export function projectIncidentDeliveries(
  authorityKey: string | null,
  observations: readonly IncidentDeliveryObservation[],
): readonly VisibleIncidentDelivery[] {
  if (!Array.isArray(observations)) return [];
  const projected: (VisibleIncidentDelivery | null)[] = [];
  const indexById = new Map<string, number>();
  for (const observation of observations) {
    if (!observation || typeof observation !== "object" || typeof observation.incidentId !== "string") continue;
    const { incidentId, read } = observation;
    const existing = indexById.get(incidentId);
    if (existing !== undefined) {
      projected[existing] = null;
      continue;
    }
    indexById.set(incidentId, projected.length);
    const model = projectIncidentDelivery({ authorityKey, incidentId, read });
    projected.push(model ? { incidentId, ...model } : null);
  }
  return projected.filter((entry): entry is VisibleIncidentDelivery => entry !== null);
}
