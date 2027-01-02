// Pure guards for customer support ticket lifecycle transitions.
// Kept free of React and network calls so each rule can be tested directly.

import { CUSTOMER_PERMISSION_KEYS, type CustomerTopic } from "./customerConsent.ts";
import type { ConsentState, HostState, Ticket, TicketState } from "../lib/supportTicket.ts";

export type TicketApplyOptions = {
  expectedId?: string | null;
  expectedOwnerId?: string | null;
  expectedTopic?: string | null;
  allowNew?: boolean;
};

const LIVE_ISSUE_STATES: readonly TicketState[] = ["assigned", "active"];
const CUSTOMER_TOPICS: readonly string[] = [
  "apple",
  "banana",
  "peach",
  "grape",
  "pineapple",
];

export function isTerminalTicketState(state: TicketState): boolean {
  return state === "cancelled" || state === "closed" || state === "expired";
}

export function isHostPendingState(state: HostState | undefined): boolean {
  // The server requires an explicit stop after a host failure, so "failed"
  // remains pending (key retained, new tickets blocked, polling continues)
  // until the host confirms "stopped".
  return (
    state === "starting" ||
    state === "connected" ||
    state === "stopping" ||
    state === "failed"
  );
}

/**
 * Cancel intent may create host-stop evidence only when the server previously
 * reported a genuine host lifecycle that can still owe a stop confirmation.
 * A ticket with no host ("none" or an omitted legacy field) or an already
 * confirmed "stopped" host must not fabricate pending stop evidence.
 */
export function requiresHostStopOnCancel(state: HostState | undefined): boolean {
  return (
    state === "starting" ||
    state === "connected" ||
    state === "stopping" ||
    state === "failed"
  );
}

export type HostStopEvidence = {
  key: string;
  ticketId: string;
};

/** Host states where a stop is owed until the host confirms "stopped". */
export function isUnconfirmedStopHostState(state: HostState | undefined): boolean {
  return state === "stopping" || state === "failed";
}

/**
 * Whether a server ticket still owes a host stop confirmation. A terminal
 * ticket with any live host lifecycle (starting/connected/stopping/failed)
 * must keep stop evidence so a later missing/404 check cannot allow a
 * duplicate request. A nonterminal ticket normally stays usable while its
 * host is starting or connected; only an explicit stopping/failed host state
 * counts as an unconfirmed stop there.
 */
export function isTicketHostStopPending(ticket: Ticket | null | undefined): boolean {
  if (ticket == null) return false;
  if (isTerminalTicketState(ticket.state)) return isHostPendingState(ticket.hostState);
  return isUnconfirmedStopHostState(ticket.hostState);
}

/** True when unconfirmed stop evidence belongs to the exact current tab key. */
export function hasUnconfirmedHostStop(
  evidence: HostStopEvidence | null | undefined,
  key: string | null,
): boolean {
  return evidence != null && key != null && evidence.key === key;
}

/**
 * Updates unconfirmed host-stop evidence from an accepted ticket. Evidence is
 * scoped to the exact tab key and ticket id; only a matching explicit
 * "stopped" receipt clears it, missing/none/incomplete responses preserve it,
 * and a different key or ticket resets it.
 */
export function nextHostStopEvidence(
  current: HostStopEvidence | null | undefined,
  key: string | null,
  ticket: Ticket | null | undefined,
): HostStopEvidence | null {
  if (key == null) return null;
  if (ticket == null) {
    return current != null && current.key === key ? current : null;
  }
  if (current != null && current.key === key) {
    if (current.ticketId !== ticket.id) {
      return isTicketHostStopPending(ticket)
        ? { key, ticketId: ticket.id }
        : null;
    }
    if (ticket.hostState === "stopped") return null;
    return current;
  }
  if (isTicketHostStopPending(ticket)) {
    return { key, ticketId: ticket.id };
  }
  return null;
}

/**
 * Hydrates pending stop evidence from the current tab's same-key marker after
 * a cold reload or portal transition. Existing evidence for the same key is
 * kept; a marker for another key, or a stale/empty response, never overwrites
 * or invents evidence.
 */
export function hydrateHostStopEvidence(
  current: HostStopEvidence | null | undefined,
  key: string | null,
  storedTicketId: string | null | undefined,
): HostStopEvidence | null {
  if (key == null) return null;
  if (current != null && current.key === key) return current;
  if (typeof storedTicketId === "string" && storedTicketId.length > 0) {
    return { key, ticketId: storedTicketId };
  }
  return null;
}

/** True only for an explicit stopped receipt bound to the exact key and ticket. */
export function isMatchingHostStopReceipt(
  evidence: HostStopEvidence | null | undefined,
  key: string | null,
  ticket: Ticket | null | undefined,
): boolean {
  return (
    evidence != null &&
    key != null &&
    evidence.key === key &&
    ticket != null &&
    ticket.id === evidence.ticketId &&
    ticket.hostState === "stopped"
  );
}

export type HostStopStorageChange = {
  remember: HostStopEvidence | null;
  forget: HostStopEvidence | null;
};

/**
 * Storage write policy for host-stop evidence. Real evidence is persisted only
 * for the current authoritative key (never overwriting another key). Evidence
 * is released only for a matching explicit stopped receipt, a removed/changed
 * key, or a superseded ticket binding under the same key — never for an unsafe
 * reset, 404 or incomplete status snapshot.
 */
export function hostStopStorageChange(
  previous: HostStopEvidence | null | undefined,
  next: HostStopEvidence | null | undefined,
  key: string | null,
  latest: Ticket | null | undefined,
): HostStopStorageChange {
  const settledByLatest =
    next != null &&
    latest != null &&
    latest.id === next.ticketId &&
    latest.hostState === "stopped" &&
    !isTicketHostStopPending(latest);
  const remember =
    next != null && key != null && next.key === key && !settledByLatest
      ? next
      : null;
  let forget: HostStopEvidence | null = null;
  if (previous != null && previous !== next) {
    const sameBinding =
      next != null &&
      next.key === previous.key &&
      next.ticketId === previous.ticketId;
    if (!sameBinding) {
      if (remember != null) {
        if (previous.key !== remember.key || previous.ticketId !== remember.ticketId) {
          forget = previous;
        }
      } else if (key == null || key !== previous.key) {
        forget = previous;
      } else if (latest != null && latest.id !== previous.ticketId) {
        forget = previous;
      } else if (isMatchingHostStopReceipt(previous, key, latest)) {
        forget = previous;
      }
    }
  }
  return { remember, forget };
}

/**
 * Scope-reset policy: preserve evidence only for the same current key,
 * discard it when the tab key switched, or seed it from the pinned ticket when
 * the current key still owns an unconfirmed host stop.
 */
export function hostStopEvidenceOnReset(
  evidence: HostStopEvidence | null | undefined,
  key: string | null,
  pinned: { id: string; key: string } | null | undefined,
  latest: Ticket | null | undefined,
): HostStopEvidence | null {
  if (key == null) return null;
  if (evidence != null && evidence.key === key) return evidence;
  if (
    pinned != null &&
    latest != null &&
    pinned.key === key &&
    pinned.id === latest.id &&
    isTicketHostStopPending(latest)
  ) {
    return { key, ticketId: latest.id };
  }
  return null;
}

export function hasOwner(ticket: Ticket | null | undefined): boolean {
  return (
    ticket != null &&
    typeof ticket.ownerId === "string" &&
    ticket.ownerId.length > 0
  );
}

export function isTicketExpired(ticket: Ticket | null | undefined, now: number): boolean {
  return (
    ticket != null &&
    (!Number.isFinite(ticket.expiresAt) || now >= ticket.expiresAt)
  );
}

export function isCustomerTopic(topic: string): topic is CustomerTopic {
  return CUSTOMER_TOPICS.includes(topic);
}

function isFiniteFuture(deadline: unknown, now: number): boolean {
  return typeof deadline === "number" && Number.isFinite(deadline) && deadline > now;
}

function isClearedPermissions(permissions: unknown): boolean {
  if (
    typeof permissions !== "object" ||
    permissions === null ||
    Array.isArray(permissions)
  ) {
    return false;
  }
  const record = permissions as Record<string, unknown>;
  if (!CUSTOMER_PERMISSION_KEYS.every((key) => record[key] === false)) {
    return false;
  }
  return Object.values(record).every((value) => value === false);
}

function viewerConfirmed(ticket: Ticket): boolean {
  // Newer servers report the viewer flag; when present it must be true.
  // Legacy servers without the field remain displayable.
  if (!("viewer" in ticket)) return true;
  const viewer = (ticket as unknown as { viewer?: unknown }).viewer;
  return viewer === undefined || viewer === true;
}

/** A displayed grant needs a live, current grant with finite future expiry and viewer. */
export function hasDisplayableGrant(
  ticket: Ticket | null | undefined,
  now: number,
): boolean {
  if (!ticket) return false;
  if ((ticket.consentState ?? "none") !== "granted") return false;
  if (isTerminalTicketState(ticket.state)) return false;
  if (!isFiniteFuture(ticket.expiresAt, now)) return false;
  if (!isFiniteFuture(ticket.codeExpiresAt, now)) return false;
  if (!viewerConfirmed(ticket)) return false;
  return true;
}

/** Consent may only be granted on a live, owned, unexpired ticket whose stop is settled. */
export function canIssueConsent(
  ticket: Ticket | null | undefined,
  now: number,
  stopRequested: boolean,
): boolean {
  if (!ticket) return false;
  if (!LIVE_ISSUE_STATES.includes(ticket.state)) return false;
  if (!hasOwner(ticket)) return false;
  if (!isFiniteFuture(ticket.expiresAt, now)) return false;
  if (stopRequested || ticket.hostState === "stopping" || ticket.hostState === "failed") {
    return false;
  }
  return true;
}

/** Displayed consent state: an expired or unconfirmed grant must never be labelled granted. */
export function displayedConsentState(
  ticket: Ticket | null | undefined,
  now: number,
): ConsentState {
  const raw = ticket?.consentState ?? "none";
  if (raw === "granted" && ticket != null) {
    if (!hasDisplayableGrant(ticket, now)) return "expired";
  }
  return raw;
}

export function isConsentActive(ticket: Ticket | null | undefined, now: number): boolean {
  return displayedConsentState(ticket, now) === "granted";
}

/**
 * Accepts a server ticket only when it is a valid forward transition.
 * Immutable topic/createdAt/expiresAt and terminal monotonicity are checked
 * across versions; same-version host and field checks stay strict.
 */
export function acceptTicketTransition(
  previous: Ticket | null,
  next: Ticket,
  options?: TicketApplyOptions,
): boolean {
  const expectedId = options?.expectedId;
  if (expectedId != null && next.id !== expectedId) return false;
  if (options?.expectedOwnerId != null && next.ownerId !== options.expectedOwnerId) {
    return false;
  }
  if (options?.expectedTopic != null && next.topic !== options.expectedTopic) {
    return false;
  }
  if (previous) {
    if (previous.id !== next.id) {
      if (!options?.allowNew) return false;
      return true;
    }
    if (next.topic !== previous.topic) return false;
    if (
      typeof previous.createdAt === "number" &&
      typeof next.createdAt === "number" &&
      next.createdAt !== previous.createdAt
    ) {
      return false;
    }
    if (
      typeof previous.expiresAt === "number" &&
      typeof next.expiresAt === "number" &&
      next.expiresAt !== previous.expiresAt
    ) {
      return false;
    }
    if (next.version < previous.version) return false;
    if (isTerminalTicketState(previous.state) && !isTerminalTicketState(next.state)) {
      return false;
    }
    if (next.version === previous.version) {
      const nextHostAt = typeof next.hostUpdatedAt === "number" ? next.hostUpdatedAt : null;
      const previousHostAt =
        typeof previous.hostUpdatedAt === "number" ? previous.hostUpdatedAt : null;
      if (nextHostAt !== null && previousHostAt !== null && nextHostAt < previousHostAt) {
        return false;
      }
      const hostAtAdvanced =
        nextHostAt !== null && previousHostAt !== null && nextHostAt > previousHostAt;
      // A confirmed stop is final at the same version regardless of the host
      // timestamp, and stopping/failed only settle to stopped, never to none.
      // A higher version may still report a fresh host lifecycle.
      if (previous.hostState === "stopped" && next.hostState !== "stopped") return false;
      if (
        (previous.hostState === "stopping" || previous.hostState === "failed") &&
        next.hostState === "none"
      ) {
        return false;
      }
      // Delayed same-version host updates must not move a live host session
      // backward or revive a host that already confirmed its stop.
      const hostRegressed =
        (previous.hostState === "connected" && next.hostState === "starting") ||
        (previous.hostState === "failed" &&
          (next.hostState === "connected" || next.hostState === "starting")) ||
        (previous.hostState === "stopped" &&
          (next.hostState === "connected" || next.hostState === "starting"));
      if (!hostAtAdvanced && hostRegressed) return false;
      // The trusted server may return an active ticket to assigned when the
      // host reports its terminal stop. Only that exact transition is allowed
      // at an unchanged version; every other field must still match exactly,
      // except the strict host stop that consumes granted consent by expiring
      // it and clearing the code and permissions while keeping the version.
      const hostStopReassign =
        previous.state === "active" &&
        next.state === "assigned" &&
        next.hostState === "stopped";
      const hostStopConsumesConsent =
        hostStopReassign &&
        previous.consentState === "granted" &&
        next.consentState === "expired" &&
        next.code === null &&
        next.codeExpiresAt === null &&
        isClearedPermissions(next.permissions) &&
        previousHostAt !== null &&
        nextHostAt !== null &&
        Number.isFinite(previousHostAt) &&
        Number.isFinite(nextHostAt) &&
        nextHostAt >= previousHostAt;
      if (next.state !== previous.state && !hostStopReassign) return false;
      if (next.ownerId !== previous.ownerId) return false;
      if (
        !hostStopConsumesConsent &&
        (next.consentState !== previous.consentState ||
          next.code !== previous.code ||
          next.codeExpiresAt !== previous.codeExpiresAt ||
          CUSTOMER_PERMISSION_KEYS.some(
            (key) => next.permissions[key] !== previous.permissions[key],
          ))
      ) {
        return false;
      }
      if (
        isHostPendingState(previous.hostState) &&
        !isHostPendingState(next.hostState) &&
        next.hostState !== "stopped" &&
        !hostAtAdvanced
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Exact field equality for one server ticket snapshot/version. */
export function sameTicketSnapshot(a: Ticket, b: Ticket): boolean {
  return (
    a.id === b.id &&
    a.topic === b.topic &&
    a.state === b.state &&
    a.version === b.version &&
    a.createdAt === b.createdAt &&
    a.expiresAt === b.expiresAt &&
    a.ownerId === b.ownerId &&
    a.code === b.code &&
    a.codeExpiresAt === b.codeExpiresAt &&
    a.hostState === b.hostState &&
    a.hostUpdatedAt === b.hostUpdatedAt &&
    (a.consentState ?? "none") === (b.consentState ?? "none") &&
    CUSTOMER_PERMISSION_KEYS.every(
      (key) => a.permissions[key] === b.permissions[key],
    )
  );
}

export type TicketReplyDecision = "apply" | "already-applied" | "newer" | "conflict";

/**
 * Decides how to apply a mutation reply against the latest applied snapshot.
 * An identical reply already applied by a racing status poll is not a conflict,
 * and a newer applied version is never undone by a stale reply.
 */
export function classifyTicketReply(
  latest: Ticket | null | undefined,
  expected: { id: string; ownerId?: string | null; topic?: string },
  reply: Ticket,
): TicketReplyDecision {
  if (!latest || latest.id !== expected.id || reply.id !== expected.id) return "conflict";
  if (expected.ownerId !== undefined) {
    if (latest.ownerId !== expected.ownerId || reply.ownerId !== expected.ownerId) {
      return "conflict";
    }
  }
  if (expected.topic !== undefined) {
    if (latest.topic !== expected.topic || reply.topic !== expected.topic) {
      return "conflict";
    }
  }
  if (latest.version > reply.version) return "newer";
  if (latest.version === reply.version) {
    return sameTicketSnapshot(latest, reply) ? "already-applied" : "conflict";
  }
  return "apply";
}

/** A grant response is accepted only when bound to the snapshot it was issued for. */
export function isAcceptedGrant(
  current: Ticket | null | undefined,
  issued: Ticket,
  now: number,
): boolean {
  if (!current) return false;
  if (!canIssueConsent(current, now, false)) return false;
  if (issued.id !== current.id) return false;
  if (issued.topic !== current.topic) return false;
  if (issued.ownerId !== current.ownerId) return false;
  if (!hasOwner(issued)) return false;
  if (issued.version < current.version) return false;
  if (issued.state !== "assigned" && issued.state !== "active") return false;
  return true;
}

/** True only when the freshly read server ticket still matches the revoke target. */
export function shouldSendRevoke(
  targetTicketId: string,
  targetOwnerId: string,
  fresh: Ticket | null | undefined,
  now: number,
): boolean {
  if (!fresh) return false;
  if (fresh.id !== targetTicketId) return false;
  if (targetOwnerId.length === 0) return false;
  if (fresh.ownerId !== targetOwnerId) return false;
  if (isTerminalTicketState(fresh.state)) return false;
  if (isTicketExpired(fresh, now)) return false;
  if ((fresh.consentState ?? "none") !== "granted") return false;
  return true;
}

export type OwnerTransition = "none" | "assigned" | "lost" | "replaced";

export function ownerTransition(
  previousOwner: string | null | undefined,
  nextOwner: string | null,
): OwnerTransition {
  if (previousOwner === nextOwner) return "none";
  if (previousOwner === undefined) return "none";
  if (previousOwner !== null && nextOwner === null) return "lost";
  if (previousOwner === null && nextOwner !== null) return "assigned";
  return "replaced";
}
