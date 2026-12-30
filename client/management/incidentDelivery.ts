export type IncidentSource = "api" | "database" | "worker" | "collector" | "relay" | "device";
export type IncidentState = "open" | "acknowledged" | "resolved";
export type IncidentRoute = "primary" | "fallback";
export type IncidentAttemptStatus = "delivered" | "failed" | "pending" | "unknown";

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

export interface IncidentDeliveryModel {
  readonly source: IncidentSource;
  readonly state: IncidentState;
  readonly assigned: boolean;
  readonly openedAt: number;
  readonly current: IncidentAttempt | null;
  readonly routes: Readonly<Record<IncidentRoute, readonly IncidentAttempt[]>>;
}

function timestamp(value: number) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

export function projectIncidentDelivery({
  authorityKey, incidentId, read,
}: IncidentDeliveryInput): IncidentDeliveryModel | null {
  if (!authorityKey || !read || read.authorityKey !== authorityKey ||
      !incidentId || incidentId.length > 64 || /[^A-Za-z0-9_-]/.test(incidentId) ||
      read.incident?.id !== incidentId) return null;

  const { source, state, assignee, openedAt, attempts } = read.incident;
  if (!["api", "database", "worker", "collector", "relay", "device"].includes(source) ||
      !["open", "acknowledged", "resolved"].includes(state) ||
      !(assignee === null || typeof assignee === "string" && assignee.length > 0) ||
      !timestamp(openedAt) || !Array.isArray(attempts)) return null;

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

  return { source, state, assigned: assignee !== null, openedAt, current, routes };
}
