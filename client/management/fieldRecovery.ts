import type { DeviceId, FieldRecovery, FieldRecoveryCommand } from "../src/components/management/contracts.ts";

const COMMAND_FIELDS = ["controlRevision", "revision", "action"];
const RESPONSE_FIELDS = ["scopeRevision", "id", "generation", "controlRevision", "revision", "state", "events"];
const EVENT_FIELDS = ["action", "actorId", "recordedAt"];
const STATES = ["none", "pending", "confirmed"] as const;
const ACTIONS = ["request", "confirm"] as const;

export const INVALID_FIELD_RECOVERY = { status: 400, code: "invalid-field-recovery" } as const;
const STALE_FIELD_RECOVERY = { status: 409, code: "stale-field-recovery" } as const;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validRevision(value: unknown): boolean {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validEvent(value: unknown, index: number): value is FieldRecovery["events"][number] {
  return exactRecord(value, EVENT_FIELDS) && value.action === ACTIONS[index] &&
    (value.actorId === null || (typeof value.actorId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value.actorId))) &&
    validTimestamp(value.recordedAt);
}

export function validFieldRecoveryCommand(value: unknown): value is FieldRecoveryCommand {
  return exactRecord(value, COMMAND_FIELDS) && validRevision(value.controlRevision) && validRevision(value.revision) &&
    (value.action === "request" || value.action === "confirm");
}

export function validFieldRecovery(
  value: unknown, id: DeviceId, command: FieldRecoveryCommand | null,
): value is FieldRecovery {
  if (!exactRecord(value, RESPONSE_FIELDS)) return false;
  const { scopeRevision, generation, controlRevision, revision, state, events } = value;
  if (value.id !== id || typeof scopeRevision !== "string" || scopeRevision === "" ||
      scopeRevision.trim() !== scopeRevision || typeof generation !== "number" ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      !validRevision(controlRevision) || !validRevision(revision) ||
      !Array.isArray(events) || events.length >= STATES.length || state !== STATES[events.length] ||
      !Array.from(events).every(validEvent)) return false;

  return command === null || (controlRevision === command.controlRevision && revision !== command.revision &&
    events.at(-1)?.action === command.action);
}

export function fieldRecoveryError(status: number, value: unknown) {
  if (!exactRecord(value, ["code"])) return null;
  if (status === 400 && value.code === INVALID_FIELD_RECOVERY.code) return INVALID_FIELD_RECOVERY;
  if (status === 409 && value.code === STALE_FIELD_RECOVERY.code) return STALE_FIELD_RECOVERY;
  return null;
}
