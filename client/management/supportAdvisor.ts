import {
  CODEC_CHOICES, CODEC_LABELS, currentCodecObservation, type CodecObservation, type FailureCategory,
} from "./codecObservation.ts";
import {
  isCurrentQualityAuthority, readFreshQuality,
  type SessionQualityAuthority, type SessionQualityReading,
} from "./sessionQuality.ts";
import {
  supportStatus, type ReviewedAssignment, type SupportCommand, type SupportReview,
} from "./supportQueue.ts";
import { describeTermination, type SupportTerminationRow } from "./supportTermination.ts";
import type { Codec, QualitySettings } from "../src/lib/api.ts";

export type AdvisorQueuePhase = "waiting" | "in-progress" | "completed";

export interface AdvisorQueueItem {
  readonly item: ReviewedAssignment;
  readonly status: ReturnType<typeof supportStatus>;
  readonly phase: AdvisorQueuePhase;
  readonly owned: boolean;
}

// Maps server-reviewed queue state to advisor queue phases without inventing actions.
export function advisorQueueItem(item: ReviewedAssignment): AdvisorQueueItem {
  const status = supportStatus(item);
  const phase: AdvisorQueuePhase = status === "open" ? "waiting"
    : status === "retired" || status === "waiting-stop" || status === "host-stop" ? "completed"
    : "in-progress";
  return { item, status, phase, owned: item.assignedToYou && !item.historical };
}

export interface AdvisorQueueView {
  readonly site: string;
  readonly reviewRevision: string;
  readonly items: readonly AdvisorQueueItem[];
  readonly phases: Readonly<Record<AdvisorQueuePhase, readonly AdvisorQueueItem[]>>;
}

// Fail closed when the reviewed scope does not match the requested site.
export function advisorQueueView(review: SupportReview, site: string): AdvisorQueueView | null {
  if (typeof site !== "string" || site.trim() === "" || review.site !== site ||
      !review.items.every(item => item.site === site)) return null;
  const items = review.items.map(advisorQueueItem);
  return {
    site,
    reviewRevision: review.reviewRevision,
    items,
    phases: {
      waiting: items.filter(entry => entry.phase === "waiting"),
      "in-progress": items.filter(entry => entry.phase === "in-progress"),
      completed: items.filter(entry => entry.phase === "completed"),
    },
  };
}

function sameQueueItem(left: ReviewedAssignment, right: ReviewedAssignment) {
  return left.revision === right.revision && left.assigned === right.assigned &&
    left.assignedToYou === right.assignedToYou &&
    left.controllerAcknowledged === right.controllerAcknowledged &&
    left.hostAcknowledged === right.hostAcknowledged &&
    left.priorRevoked === right.priorRevoked && left.hostConfirmedStop === right.hostConfirmedStop &&
    left.historical === right.historical &&
    left.actions.length === right.actions.length &&
    left.actions.every((action, index) => action === right.actions[index]) &&
    left.events.length === right.events.length;
}

function claimOutcomeValid(before: ReviewedAssignment, after: ReviewedAssignment) {
  return after.revision !== before.revision &&
    after.assigned === true && after.assignedToYou === true &&
    before.controllerAcknowledged === after.controllerAcknowledged &&
    before.hostAcknowledged === after.hostAcknowledged &&
    before.priorRevoked === after.priorRevoked &&
    before.hostConfirmedStop === after.hostConfirmedStop;
}

function controllerAckOutcomeValid(before: ReviewedAssignment, after: ReviewedAssignment) {
  return before.controllerAcknowledged === false && after.controllerAcknowledged === true &&
    before.assigned === after.assigned && before.assignedToYou === after.assignedToYou &&
    before.hostAcknowledged === after.hostAcknowledged &&
    before.priorRevoked === after.priorRevoked &&
    before.hostConfirmedStop === after.hostConfirmedStop;
}

function revokeOutcomeValid(before: ReviewedAssignment, after: ReviewedAssignment) {
  const removed = before.assigned === true && after.assigned === false;
  const revoked = before.priorRevoked === false && after.priorRevoked === true;
  return (removed || revoked) &&
    before.controllerAcknowledged === after.controllerAcknowledged &&
    before.hostAcknowledged === after.hostAcknowledged &&
    before.hostConfirmedStop === after.hostConfirmedStop;
}

// The mutation response must belong to this exact command and show the target changed
// in the way the command allows, without unrelated acknowledgement or assignment changes.
export function supportMutationAccepted(
  previous: SupportReview, command: SupportCommand, next: SupportReview,
): boolean {
  const { action, site, deviceId, generation, revision, authorityRevision } = command;
  if (typeof action !== "string" || action.trim() === "" ||
      typeof authorityRevision !== "string" || authorityRevision.trim() === "") return false;
  if (typeof site !== "string" || site.trim() === "" ||
      previous.site !== site || next.site !== site ||
      next.items.some(item => item.site !== site)) return false;
  if (previous.reviewRevision !== authorityRevision) return false;
  const beforeMatches = previous.items.filter(item => item.site === site &&
    item.deviceId === deviceId && item.generation === generation && item.revision === revision);
  if (beforeMatches.length !== 1) return false;
  const before = beforeMatches[0];
  if (!before.actions.includes(action)) return false;
  const candidates = next.items.filter(item => item.site === site &&
    item.deviceId === deviceId && item.generation === generation &&
    item.historical === before.historical);
  if (candidates.length !== 1) return false;
  const after = candidates[0];
  if (sameQueueItem(before, after)) return false;
  switch (action) {
    case "claim": return claimOutcomeValid(before, after);
    case "controller-ack": return controllerAckOutcomeValid(before, after);
    case "revoke":
    case "offboard": return revokeOutcomeValid(before, after);
    default: return false;
  }
}

export function advisorSessionView(row: SupportTerminationRow, language: "ko" | "en") {
  return { ...describeTermination(row, language), active: row.state === "active" };
}

export interface AdvisorQualityTarget {
  readonly fps: number;
  readonly bitrateKbps: number;
  readonly maxShort: number;
  readonly adaptive: boolean;
  readonly codec: Codec;
}

// Configured targets are projected separately from measured observations.
export function advisorQualityTarget(value: QualitySettings | null | undefined): AdvisorQualityTarget | null {
  if (!value || typeof value !== "object") return null;
  const { fps, bitrateKbps, maxShort, adaptive, codec } = value;
  if (!Number.isSafeInteger(fps) || fps <= 0 || !Number.isSafeInteger(bitrateKbps) || bitrateKbps < 0 ||
      !Number.isSafeInteger(maxShort) || maxShort < 0 || typeof adaptive !== "boolean" ||
      !CODEC_CHOICES.some(choice => choice === codec)) return null;
  return Object.freeze({ fps, bitrateKbps, maxShort, adaptive, codec });
}

// A measurement only applies while its session is active, its operator is unchanged,
// and its authority has not expired. Handover, termination and expiry drop it.
export function advisorQualityAuthority(
  authority: SessionQualityAuthority | null | undefined,
  session: { readonly id: string; readonly state: SupportTerminationRow["state"] },
  operatorId: string,
  now: number,
): SessionQualityAuthority | null {
  if (!authority || session.state !== "active" || typeof operatorId !== "string" || operatorId === "" ||
      authority.sessionId !== session.id || authority.principal.operatorId !== operatorId ||
      !isCurrentQualityAuthority(authority, now)) return null;
  return authority;
}

export interface AdvisorQualityView {
  readonly applies: boolean;
  readonly measured: SessionQualityReading | null;
  readonly observedAtIso: string | null;
}

export function advisorQualityView(
  authority: SessionQualityAuthority | null, raw: unknown, now: number,
): AdvisorQualityView {
  if (!authority || !isCurrentQualityAuthority(authority, now)) {
    return { applies: false, measured: null, observedAtIso: null };
  }
  const measured = readFreshQuality(raw, now);
  let observedAtIso: string | null = null;
  if (measured) {
    const date = new Date(measured.observedAt);
    observedAtIso = Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return { applies: true, measured, observedAtIso };
}

export interface AdvisorCodecView {
  readonly deviceId: string;
  readonly generation: number;
  readonly codec: string | null;
  readonly supported: boolean | null;
  readonly failureCategory: FailureCategory | null;
  readonly evidence: "unreported" | "supported" | "unsupported";
}

export function advisorCodecView(
  value: unknown, scopeRevision: number, deviceId: string,
): AdvisorCodecView | null {
  const current: CodecObservation | null = currentCodecObservation(value, scopeRevision, deviceId);
  if (!current) return null;
  const evidence = current.evidence;
  const state: AdvisorCodecView["evidence"] = evidence === null ? "unreported"
    : evidence.supported ? "supported" : "unsupported";
  return Object.freeze({
    deviceId: current.deviceId,
    generation: current.generation,
    codec: evidence ? CODEC_LABELS[evidence.codec] : null,
    supported: evidence ? evidence.supported : null,
    failureCategory: evidence ? evidence.failureCategory : null,
    evidence: state,
  });
}
