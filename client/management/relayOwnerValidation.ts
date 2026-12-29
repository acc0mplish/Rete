import type { RelayNoticeTarget } from "../src/components/management/relayNoticeTypes.ts";
import type { RelayOwnerCommand, RelayOwnerSummary } from "../src/components/management/relayOwnerTypes.ts";
import { exactRecord, positiveInteger } from "./batchValidation.ts";
import { validCount } from "./groupHealth.ts";
import { validRelayNoticeScope, validRelayNoticeTarget } from "./relayNoticeValidation.ts";

const COMMAND_FIELDS = ["pool", "revision", "assignmentRevision", "ownerId"];
const SUMMARY_FIELDS = [
  "scopeRevision", "pool", "revision", "assignmentRevision", "affected", "unassigned", "orphaned", "owners",
];
const OWNER_FIELDS = ["id", "count"];

function validAssignmentRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function validOwnerId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9_-]/.test(value);
}

export function validRelayOwnerCommand(value: unknown): value is RelayOwnerCommand {
  return exactRecord(value, COMMAND_FIELDS) &&
    validRelayNoticeTarget({ pool: value.pool, revision: value.revision }) &&
    validAssignmentRevision(value.assignmentRevision) && (value.ownerId === null || validOwnerId(value.ownerId));
}

export function validRelayOwnerSummary(
  value: unknown, target: RelayNoticeTarget, ownerId?: string | null,
): value is RelayOwnerSummary {
  if (!exactRecord(value, SUMMARY_FIELDS) || !validRelayNoticeScope(value.scopeRevision) ||
      value.pool !== target.pool || value.revision !== target.revision ||
      !validAssignmentRevision(value.assignmentRevision) || !positiveInteger(value.affected) ||
      !validCount(value.unassigned) || !validCount(value.orphaned) || !Array.isArray(value.owners)) return false;

  // Subtract from the validated total so oversized sums never lose integer precision.
  let remaining = value.affected - value.unassigned;
  if (value.orphaned > remaining) return false;
  remaining -= value.orphaned;
  let previousId = "";
  for (const owner of value.owners) {
    if (!exactRecord(owner, OWNER_FIELDS) || !validOwnerId(owner.id) || owner.id <= previousId ||
        !positiveInteger(owner.count) || owner.count > remaining) return false;
    remaining -= owner.count;
    previousId = owner.id;
  }
  if (remaining !== 0) return false;
  if (ownerId === undefined) return true;
  if (ownerId === null) return value.unassigned === value.affected;
  return value.owners.length === 1 && previousId === ownerId && value.unassigned === 0 && value.orphaned === 0;
}
