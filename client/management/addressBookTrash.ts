import { addressBookScopeKey, type AddressBookScope } from "./addressBookAccess.ts";
import type { InventoryResult } from "../src/components/management/contracts.ts";

export type Target = Readonly<{
  relayId: string;
  code: string;
  binding: string;
  siteId: string;
  groupId: string | null;
  generation: number;
  scopeEpoch: number;
}>;

export type AddressBookTrashSnapshot = Readonly<{
  scope: AddressBookScope;
  // Rows from retention.trash for this scope. A host may retain expired rows
  // from its last verified projection to explain why they cannot be restored.
  records: readonly unknown[];
  // Legacy host input. A matching string cannot establish safe display provenance.
  verifiedLabels?: WeakMap<object, string>;
}>;

export type AddressBookRestoreCommand = Readonly<{
  action: "restore"; target: Target; editVersion: string; scopeRevision: string;
}>;

export type AddressBookRestore = (
  command: AddressBookRestoreCommand,
  context: Readonly<{
    accountInstance: string;
    organizationId: string;
    memberId: string;
    signal: AbortSignal;
  }>,
) => Promise<Readonly<{ scopeEpoch: number; editVersion: string }>>;

/**
 * Optional scoped reader supplied by the management inventory. The host owns
 * login verification and returns the current recovery scope; TeamBook only
 * offers deletion recovery when both operations are actually available.
 */
export interface AddressBookTrashInventory {
  readonly addressBookTrash?: (request: Readonly<{
    scopeRevision: string;
    signal: AbortSignal;
    admin: true;
  }>) => Promise<InventoryResult<AddressBookTrashSnapshot>>;
  readonly restoreAddressBook?: AddressBookRestore;
}

export type AddressBookTrashReader = Readonly<{
  addressBookTrash: NonNullable<AddressBookTrashInventory["addressBookTrash"]>;
  restoreAddressBook: AddressBookRestore;
}>;

/** Returns a reader only when the inventory actually implements both operations. */
export function addressBookTrashReader(inventory: unknown): AddressBookTrashReader | null {
  if (!inventory || typeof inventory !== "object") return null;
  const candidate = inventory as Partial<AddressBookTrashInventory>;
  return typeof candidate.addressBookTrash === "function" && typeof candidate.restoreAddressBook === "function"
    ? { addressBookTrash: candidate.addressBookTrash, restoreAddressBook: candidate.restoreAddressBook }
    : null;
}

export type AddressBookTrashScopeCheck = Readonly<{
  organizationId: string;
  memberId: string;
  scopeRevision: string;
  siteIds: readonly string[];
}>;

/**
 * Accepts a reader snapshot only when it belongs to the current verified
 * administrator session and every returned site is inside the session scope.
 */
export function scopedAddressBookTrash(
  snapshot: unknown,
  expected: AddressBookTrashScopeCheck,
): AddressBookTrashSnapshot | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const value = snapshot as Record<string, unknown>;
  const scope = value.scope;
  if (!scope || typeof scope !== "object") return null;
  const { accountInstance, organizationId, memberId, scopeRevision, siteIds } = scope as Record<string, unknown>;
  if (typeof accountInstance !== "string" || !accountInstance.trim() ||
      organizationId !== expected.organizationId || memberId !== expected.memberId ||
      scopeRevision !== expected.scopeRevision || !Array.isArray(siteIds) ||
      !siteIds.every(id => typeof id === "string" && id !== "" && expected.siteIds.includes(id)) ||
      !Array.isArray(value.records)) return null;
  if (value.verifiedLabels !== undefined && !(value.verifiedLabels instanceof WeakMap)) return null;
  return snapshot as AddressBookTrashSnapshot;
}

export function validAddressBookRestoreReceipt(
  command: AddressBookRestoreCommand,
  receipt: unknown,
): receipt is Readonly<{ scopeEpoch: number; editVersion: string }> {
  if (!receipt || typeof receipt !== "object") return false;
  const { scopeEpoch, editVersion } = receipt as Record<string, unknown>;
  return scopeEpoch === command.target.scopeEpoch + 1 &&
    version(editVersion) && editVersion !== command.editVersion;
}

type RecordData = { target: Target; editVersion: string; recoverUntil: number; source: object };
declare const reviewBrand: unique symbol;
export type AddressBookReview = Readonly<{ [reviewBrand]: true }>;
const reviews = new WeakMap<AddressBookReview, { scopeKey: string; recordKey: string }>();
type Outcome = "restored" | "expired" | "changed" | "unavailable" | "discarded" | "denied";

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const version = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const numbering = new WeakMap<AddressBookScope, { next: number; rows: WeakMap<object, number> }>();

function displayLabel(scope: AddressBookScope, source: object): string {
  let sequence = numbering.get(scope);
  if (!sequence) {
    sequence = { next: 1, rows: new WeakMap() };
    numbering.set(scope, sequence);
  }
  let number = sequence.rows.get(source);
  if (number === undefined) {
    number = sequence.next++;
    sequence.rows.set(source, number);
  }
  return `복구 항목 #${number}`;
}

function parse(value: unknown): RecordData | null {
  if (!value || typeof value !== "object") return null;
  const { relayId, code, binding, siteId, groupId, generation, scopeEpoch, editVersion, recoverUntil } =
    value as Record<string, unknown>;
  if (!id(relayId) || !id(code) || typeof binding !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(binding) ||
      typeof siteId !== "string" || (groupId !== null && !version(groupId)) ||
      !positive(generation) || !positive(scopeEpoch) || !Number.isSafeInteger(scopeEpoch + 1) ||
      !version(editVersion) || !positive(recoverUntil) || recoverUntil > 8_640_000_000_000_000) return null;

  return { target: { relayId, code, binding, siteId, groupId, generation, scopeEpoch }, editVersion, recoverUntil, source: value };
}

const relayKey = ({ relayId, code }: Pick<Target, "relayId" | "code">) => JSON.stringify([relayId, code]);
const recordKey = ({ target, editVersion, recoverUntil }: RecordData) =>
  JSON.stringify([target, editVersion, recoverUntil]);

function scopedRecords({ scope, records }: AddressBookTrashSnapshot): RecordData[] {
  const counts = new Map<string, number>();
  for (const value of records) {
    if (!value || typeof value !== "object") continue;
    const { relayId, code } = value as Record<string, unknown>;
    if (id(relayId) && id(code)) {
      const key = relayKey({ relayId, code });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const parsed = records.flatMap(value => {
    const row = parse(value);
    return row ? [row] : [];
  });
  return parsed.filter(row => counts.get(relayKey(row.target)) === 1 && scope.siteIds.includes(row.target.siteId));
}

export function addressBookTrashRows(snapshot: AddressBookTrashSnapshot, now: number) {
  const scopeKey = addressBookScopeKey(snapshot.scope);
  return scopedRecords(snapshot).map(row => {
    const review = Object.freeze({}) as AddressBookReview;
    reviews.set(review, { scopeKey, recordKey: recordKey(row) });
    return { label: displayLabel(snapshot.scope, row.source), recoverUntil: row.recoverUntil, expired: !(now < row.recoverUntil), review };
  });
}

export function sameAddressBookReview(left: AddressBookReview, right: AddressBookReview): boolean {
  const first = reviews.get(left);
  const second = reviews.get(right);
  return !!first && !!second && first.scopeKey === second.scopeKey && first.recordKey === second.recordKey;
}

export async function restoreAddressBookRecord(
  review: AddressBookReview,
  readCurrent: () => AddressBookTrashSnapshot | null,
  now: () => number,
  restore: AddressBookRestore,
  signal: AbortSignal,
): Promise<Outcome> {
  const reviewed = reviews.get(review);
  const snapshot = readCurrent();
  if (signal.aborted || !reviewed || !snapshot || addressBookScopeKey(snapshot.scope) !== reviewed.scopeKey) {
    return "discarded";
  }
  const row = scopedRecords(snapshot).find(candidate => recordKey(candidate) === reviewed.recordKey);
  if (!row) return "changed";
  if (!(now() < row.recoverUntil)) return "expired";

  const { accountInstance, organizationId, memberId, scopeRevision } = snapshot.scope;
  const command: AddressBookRestoreCommand = {
    action: "restore", target: row.target, editVersion: row.editVersion, scopeRevision,
  };
  let outcome: Outcome;
  try {
    const receipt = await restore(command,
      { accountInstance, organizationId, memberId, signal });
    outcome = validAddressBookRestoreReceipt(command, receipt) ? "restored" : "unavailable";
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    outcome = status === 401 || status === 403 ? "denied"
      : status === 404 || status === 409 ? "changed" : "unavailable";
  }
  const latest = readCurrent();
  if (signal.aborted || !latest || addressBookScopeKey(latest.scope) !== reviewed.scopeKey) return "discarded";
  if (outcome === "denied") return outcome;
  const current = scopedRecords(latest).find(candidate => relayKey(candidate.target) === relayKey(row.target));
  if (current && recordKey(current) !== reviewed.recordKey) return "changed";
  return outcome;
}
