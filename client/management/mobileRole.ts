export type MobileRolePlatform = "android" | "ios";
export type MobileRoleKind = "controller" | "share";
export type MobileRoleDisplay = "active" | "stopped" | "stale" | "unknown" | "not-applicable";
export type MobileRoleInput = "enabled" | "disabled" | "view-only" | "unknown" | "not-applicable";

/** Sole server DTO. An access failure carries no DTO at all. */
export interface MobileRoleDto {
  readonly organizationId: string;
  readonly siteId: string;
  readonly deviceId: string;
  readonly generation: number;
  readonly observationEpoch: number;
  readonly sequence: number;
  readonly platform: MobileRolePlatform;
  readonly role: MobileRoleKind;
  readonly display: MobileRoleDisplay;
  readonly input: MobileRoleInput;
  readonly lastSeenAt: number | null;
  readonly delayed: boolean;
}

/** Current target and access result. `allowed` must be true to show a role. */
export interface MobileRoleScope {
  readonly organizationId: string;
  readonly siteId: string;
  readonly deviceId: string;
  readonly generation: number;
  readonly observationEpoch: number;
  readonly allowed: boolean;
}

const PLATFORMS = ["android", "ios"] as const;
const ROLES = ["controller", "share"] as const;
const DISPLAYS = ["active", "stopped", "stale", "unknown", "not-applicable"] as const;
const INPUTS = ["enabled", "disabled", "view-only", "unknown", "not-applicable"] as const;

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 &&
    /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value);
}

function isGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isLastSeenAt(value: unknown): value is number | null {
  return value === null || (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
    !Number.isNaN(new Date(value).getTime()) && new Date(value).getTime() === value
  );
}

/**
 * Accepts only the server DTO for the current device generation and allowed scope.
 * Returns a frozen copy with no extra fields, or null when access is denied,
 * the payload is invalid, the role is not controller/share, or the binding changed.
 */
export function projectMobileRole(value: unknown, scope: MobileRoleScope): MobileRoleDto | null {
  if (!scope || scope.allowed !== true || !isIdentifier(scope.deviceId) || !isGeneration(scope.generation)) {
    return null;
  }
  if (!isRecord(value)) return null;

  const { organizationId, siteId, deviceId, generation, observationEpoch, sequence, platform, role, display, input, lastSeenAt, delayed } = value;
  if (!isIdentifier(organizationId) || !isIdentifier(siteId) ||
      organizationId !== scope.organizationId || siteId !== scope.siteId ||
      !isIdentifier(deviceId) || !isGeneration(generation) ||
      deviceId !== scope.deviceId || generation !== scope.generation ||
      !isGeneration(observationEpoch) || observationEpoch !== scope.observationEpoch || !isGeneration(sequence) ||
      !oneOf(PLATFORMS, platform) || !oneOf(ROLES, role) ||
      !oneOf(DISPLAYS, display) || !oneOf(INPUTS, input) ||
      !isLastSeenAt(lastSeenAt) || typeof delayed !== "boolean") {
    return null;
  }

  let projectedInput: MobileRoleInput = input;
  if (role === "share" && platform === "ios") {
    projectedInput = "view-only";
  } else if (platform === "android" && input === "enabled" &&
      (delayed || lastSeenAt === null || display === "stale" || (role === "share" && display !== "active"))) {
    projectedInput = "unknown";
  }

  return Object.freeze({
    organizationId, siteId, deviceId, generation, observationEpoch, sequence, platform, role, display,
    input: projectedInput, lastSeenAt, delayed,
  });
}

type Watermark = Pick<MobileRoleDto, "generation" | "observationEpoch" | "sequence">;
export type MobileRoleHistory = {
  readonly marks: ReadonlyMap<string, Watermark>;
  readonly current: MobileRoleDto | null;
};

const roleKey = (dto: MobileRoleDto) => JSON.stringify([dto.organizationId, dto.siteId, dto.deviceId]);

// One mounted login owns this history. Only the visible target retains a payload.
export function observeMobileRole(history: MobileRoleHistory, incoming: MobileRoleDto | null): MobileRoleHistory {
  const { marks, current } = history;
  const cleared = () => current ? { marks, current: null } : history;
  if (!incoming) return cleared();
  const key = roleKey(incoming);
  const prior = marks.get(key);
  // Never evict a replay fence to make room for an unobserved device.
  if (!prior && marks.size >= 512) return cleared();
  const order = prior ? incoming.generation - prior.generation ||
    incoming.observationEpoch - prior.observationEpoch || incoming.sequence - prior.sequence : 1;
  if (order <= 0) {
    if (!current || roleKey(current) !== key || current.generation !== incoming.generation) return cleared();
    if (order === 0 && incoming.delayed && !current.delayed &&
        (current.display !== "stopped" || (incoming.display === "stopped" &&
          incoming.role === current.role && incoming.platform === current.platform))) {
      return { marks, current: incoming };
    }
    return history;
  }
  const { generation, observationEpoch, sequence } = incoming;
  const next = new Map(marks);
  next.set(key, { generation, observationEpoch, sequence });
  return { marks: next, current: incoming };
}
