// UI lookup table for the closed set of 14 core reason codes (PRD-1 section 6,
// PRD-2 appendix G). Names, wire values, display priority and visibility mirror
// `crates/airhand-module/src/reason.rs`; `reason-codes.test.ts` compares this
// table against the Rust enum on every test run.
import { moduleText, type ModuleLang, type ModuleMsgKey } from "./module-i18n.ts";

export const REASON_CODE_NAMES = [
  "not_included",
  "disabled_local",
  "dependency_unavailable",
  "policy_denied",
  "approval_denied",
  "entitlement_required",
  "entitlement_expired",
  "peer_unsupported",
  "platform_unavailable",
  "module_busy",
  "session_mode_forbidden",
  "quota_exceeded",
  "audit_unavailable",
  "temporarily_unavailable",
] as const;

export type ReasonCodeName = (typeof REASON_CODE_NAMES)[number];

export interface ReasonCodeUiEntry {
  readonly code: ReasonCodeName;
  /** Wire value from PRD-2 appendix G. */
  readonly wire: number;
  /** Display rank from PRD-1 section 6; smaller is shown first. */
  readonly displayPriority: number;
  /** Whether user-facing UI displays this reason (`not_included` and reserved quota are hidden). */
  readonly displayed: boolean;
  readonly labelKey: ModuleMsgKey;
  readonly actionKey: ModuleMsgKey;
}

type EntryWithoutKeys = Omit<ReasonCodeUiEntry, "labelKey" | "actionKey">;

const ENTRIES: EntryWithoutKeys[] = [
  { code: "not_included", wire: 1, displayPriority: 11, displayed: false },
  { code: "disabled_local", wire: 2, displayPriority: 0, displayed: true },
  { code: "dependency_unavailable", wire: 3, displayPriority: 4, displayed: true },
  { code: "policy_denied", wire: 4, displayPriority: 10, displayed: true },
  { code: "approval_denied", wire: 5, displayPriority: 8, displayed: true },
  { code: "entitlement_required", wire: 6, displayPriority: 9, displayed: true },
  { code: "entitlement_expired", wire: 7, displayPriority: 9, displayed: true },
  { code: "peer_unsupported", wire: 8, displayPriority: 2, displayed: true },
  { code: "platform_unavailable", wire: 9, displayPriority: 3, displayed: true },
  { code: "module_busy", wire: 10, displayPriority: 5, displayed: true },
  { code: "session_mode_forbidden", wire: 11, displayPriority: 1, displayed: true },
  { code: "quota_exceeded", wire: 12, displayPriority: 12, displayed: false },
  { code: "audit_unavailable", wire: 13, displayPriority: 7, displayed: true },
  { code: "temporarily_unavailable", wire: 14, displayPriority: 6, displayed: true },
];

export const REASON_CODES: readonly ReasonCodeUiEntry[] = Object.freeze(
  ENTRIES.map((entry) => {
    const labelKey = `reason.${entry.code}.label` as ModuleMsgKey;
    const actionKey = `reason.${entry.code}.action` as ModuleMsgKey;
    return Object.freeze({ ...entry, labelKey, actionKey });
  }),
);

const BY_NAME = new Map<ReasonCodeName, ReasonCodeUiEntry>(REASON_CODES.map((entry) => [entry.code, entry]));
const BY_WIRE = new Map<number, ReasonCodeUiEntry>(REASON_CODES.map((entry) => [entry.wire, entry]));

/** Visible reasons in core display-priority order (ties by wire value). */
export const REASON_DISPLAY_ORDER: readonly ReasonCodeName[] = Object.freeze(
  [...REASON_CODES]
    .filter((entry) => entry.displayed)
    .sort((a, b) => a.displayPriority - b.displayPriority || a.wire - b.wire)
    .map((entry) => entry.code),
);

export function reasonEntry(code: ReasonCodeName): ReasonCodeUiEntry {
  const entry = BY_NAME.get(code);
  if (!entry) throw new Error(`unknown reason code: ${code}`);
  return entry;
}

/** PRD-2 appendix G: unknown wire values are treated as `temporarily_unavailable`. */
export function reasonEntryForWire(value: number): ReasonCodeUiEntry {
  return BY_WIRE.get(value) ?? reasonEntry("temporarily_unavailable");
}

export function reasonPriorityKey(code: ReasonCodeName): readonly [number, number] {
  const entry = reasonEntry(code);
  return [entry.displayPriority, entry.wire];
}

/** Picks the user-facing reason with the same ordering as core `select_display_reason`. */
export function selectDisplayReason(reasons: readonly ReasonCodeName[]): ReasonCodeName | null {
  let best: ReasonCodeName | null = null;
  let bestKey: readonly [number, number] | null = null;
  for (const code of reasons) {
    const key = reasonPriorityKey(code);
    if (bestKey === null || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      best = code;
      bestKey = key;
    }
  }
  return best;
}

export function reasonLabel(code: ReasonCodeName, lang: ModuleLang = "en"): string {
  return moduleText(reasonEntry(code).labelKey, lang);
}

export function reasonAction(code: ReasonCodeName, lang: ModuleLang = "en"): string {
  return moduleText(reasonEntry(code).actionKey, lang);
}

export function reasonText(code: ReasonCodeName, lang: ModuleLang = "en"): { label: string; action: string } {
  return { label: reasonLabel(code, lang), action: reasonAction(code, lang) };
}
