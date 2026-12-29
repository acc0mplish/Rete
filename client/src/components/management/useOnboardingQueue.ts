import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { validSessionRevision } from "../../../management/sessionIdentity.ts";
import type {
  EnrollmentCode, EnrollmentCodeRequest, EnrollmentCodeResult, EnrollmentCodeStatus,
  EnrollmentException, EnrollmentExceptionCommand, EnrollmentExceptionHistory, EnrollmentExceptionResult,
  EnrollmentProof, EnrollmentProofCommand, EnrollmentProofResult,
  EnrollmentReview, EnrollmentReviewCommand, EnrollmentReviewResult, Inventory, InventoryError,
  InventoryResult, ManagementSession, OnboardingException, OnboardingItem, OnboardingPage, OnboardingQuery,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

export type OnboardingReader = Pick<Inventory,
  "listOnboarding" | "enrollmentReview" | "enrollmentProof" | "issueEnrollmentCode" | "enrollmentCodeStatus" |
  "enrollmentCodeSummary" | "enrollmentException" | "enrollmentExceptionHistory" | "listEnrollmentAudit" | "getAssetLookup">;

const ONBOARDING_PAGE_SIZE = 20;
type OnboardingFilters = Required<Pick<OnboardingQuery, "q" | "site" | "stage" | "collection">> &
  Pick<OnboardingQuery, "age" | "review" | "exception" | "reason" | "ownership">;
const EMPTY_FILTERS: OnboardingFilters = { q: "", site: null, stage: null, collection: "all" };
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function allowsOnboardingOwnership(
  exception: OnboardingException | "" | undefined,
): exception is Exclude<OnboardingException, "none" | "mine"> {
  return exception === "all" || exception === "blocked" || exception === "ready" || exception === "scheduled";
}

export function scopeOnboardingPage(
  page: OnboardingPage,
  session: ManagementSession,
  cursors: readonly (string | null)[] = [null],
  exception?: OnboardingException,
  reason?: OnboardingQuery["reason"],
  ownership?: OnboardingQuery["ownership"],
): InventoryResult<OnboardingPage> {
  const remaining = page.total - (cursors.length - 1) * ONBOARDING_PAGE_SIZE;
  if (!Number.isSafeInteger(page.total) || cursors.length < 1 || remaining < 0 ||
      (remaining === 0 && cursors.length > 1) ||
      page.items.length !== Math.min(remaining, ONBOARDING_PAGE_SIZE)) return UNAVAILABLE;
  if (remaining > ONBOARDING_PAGE_SIZE) {
    if (!page.nextCursor?.trim() || cursors.includes(page.nextCursor)) return UNAVAILABLE;
  } else if (page.nextCursor !== null) return UNAVAILABLE;

  const allowed = new Set(session.scope.sites.map(site => site.id));
  if (page.scopeRevision !== session.scopeRevision || page.items.some(row => !allowed.has(row.siteId))) {
    return UNAVAILABLE;
  }
  if (exception === undefined) {
    if (page.exceptionCounts !== undefined || page.items.some(row => row.exception !== undefined)) return UNAVAILABLE;
  } else if (!supportsOnboardingException(session) || !page.exceptionCounts || page.items.some(row =>
    row.exception === undefined || (row.exception !== null &&
      row.exception.mine !== (row.exception.ownerId === session.principal.id)))) {
    return UNAVAILABLE;
  }
  if (page.reason !== reason || (reason !== undefined && (
    !supportsOnboardingReason(session) || exception === undefined || exception === "none" ||
    page.items.some(row => row.exception?.reason !== reason)
  ))) return UNAVAILABLE;
  if (ownership === undefined) {
    if ("ownership" in page) return UNAVAILABLE;
  } else {
    const counts = page.exceptionCounts;
    if (page.ownership !== ownership || (ownership !== "mine" && ownership !== "others") ||
        !supportsOnboardingOwnership(session) || !allowsOnboardingOwnership(exception) ||
        !counts || counts.none !== 0) return UNAVAILABLE;
    const retries = ["blocked", "ready", "scheduled"] as const;
    const active = counts.blocked + counts.ready + counts.scheduled;
    if (!Number.isSafeInteger(active) || retries.some(retry =>
      !Number.isSafeInteger(counts[retry]) || counts[retry] < 0 ||
      page.items.filter(row => row.exception?.retry === retry).length > counts[retry]
    ) || counts.mine !== (ownership === "mine" ? active : 0) ||
      page.total !== (exception === "all" ? active : counts[exception]) ||
      page.items.some(row => row.stage !== "planned" || !row.exception || row.exception.mine !== (ownership === "mine") ||
        !retries.includes(row.exception.retry) || (exception !== "all" && row.exception.retry !== exception))) {
      return UNAVAILABLE;
    }
  }
  return { ok: true, data: page };
}

export function useOnboardingQueue(
  inventory: OnboardingReader,
  session: ManagementSession,
  onAccessError: (error: InventoryError) => void,
) {
  const [request, setRequest] = useState({
    filters: EMPTY_FILTERS,
    cursors: [null] as readonly (string | null)[],
    version: 0,
    discarded: false,
  });
  const { filters, cursors, version, discarded } = request;
  const cursor = cursors[cursors.length - 1] ?? null;
  const read = useCallback(async (signal: AbortSignal) => {
    const result = await inventory.listOnboarding?.({ ...filters, cursor }, {
      scopeRevision: session.scopeRevision,
      signal,
    });
    // Access failures still apply after closing or changing filters in the same session.
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    return result?.ok
      ? scopeOnboardingPage(result.data, session, cursors, filters.exception, filters.reason, filters.ownership)
      : result ?? UNAVAILABLE;
  }, [inventory, session, filters, cursor, cursors, onAccessError]);

  const state = useLoad(String(version), discarded ? null : read);
  const failure = state.kind === "error" ? state.error : null;

  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  function apply(next: OnboardingFilters) {
    setRequest(current => ({ filters: next, cursors: [null], version: current.version + 1, discarded: false }));
  }
  function previous() {
    if (!page || cursors.length === 1) return;
    setRequest({ ...request, cursors: cursors.slice(0, -1), version: version + 1 });
  }
  function next() {
    if (!page?.nextCursor) return;
    setRequest({ ...request, cursors: [...cursors, page.nextCursor], version: version + 1 });
  }
  return {
    page, failure, filters, apply, previous, next, discarded,
    discard: () => setRequest(current => ({ ...current, discarded: true })),
    pageNumber: cursors.length,
    reset: () => apply(EMPTY_FILTERS),
    first: () => apply(filters),
  };
}

const fingerprintPattern = /^[0-9a-f]{64}$(?![\s\S])/;

function supportsEnrollmentReview(inventory: OnboardingReader, session: ManagementSession) {
  return !!inventory.enrollmentReview && session.enrollmentReviewSupported === true &&
    session.principal.role === "admin" && session.permissions.organization;
}

export function supportsOnboardingReview(inventory: OnboardingReader, session: ManagementSession) {
  return supportsEnrollmentReview(inventory, session) && session.onboardingReviewSupported === true;
}

export function supportsOnboardingException(session: ManagementSession) {
  return session.enrollmentExceptionSupported === true && session.onboardingExceptionSupported === true &&
    session.principal.role === "admin" && session.permissions.organization;
}

export function supportsOnboardingReason(session: ManagementSession) {
  return supportsOnboardingException(session) && session.onboardingReasonSupported === true;
}

export function supportsOnboardingOwnership(session: ManagementSession) {
  return supportsOnboardingException(session) && session.onboardingOwnershipSupported === true;
}

export function canReviewEnrollment(inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem) {
  return supportsEnrollmentReview(inventory, session) &&
    row.stage === "planned" && row.generation === null && session.scope.sites.some(site => site.id === row.siteId);
}

export function canManageEnrollmentException(inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem) {
  return !!inventory.enrollmentException && session.enrollmentExceptionSupported === true &&
    session.principal.role === "admin" && session.permissions.organization &&
    row.stage === "planned" && row.generation === null && session.scope.sites.some(site => site.id === row.siteId);
}

type ExceptionState =
  | { kind: "loading" | "missing" | "unavailable" | "stale" | "unconfirmed" | "denied" }
  | { kind: "ready"; data: EnrollmentException };

export function useEnrollmentException(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  onAccessError: (error: InventoryError) => void,
) {
  const [state, setState] = useState<ExceptionState>({ kind: "loading" });
  const active = useRef<AbortController | null>(null);
  const current = useRef<EnrollmentException | null>(null);
  const { id, siteId } = row;
  const { scopeRevision, principal } = session;
  const supported = canManageEnrollmentException(inventory, session, row);

  const query = useCallback(async (body: EnrollmentExceptionCommand | null) => {
    if (active.current || !supported || !inventory.enrollmentException) return;
    if (body && current.current?.revision !== body.revision) return;

    const controller = new AbortController();
    active.current = controller;
    current.current = null;
    setState({ kind: "loading" });
    let result: EnrollmentExceptionResult = UNAVAILABLE;
    try {
      result = await inventory.enrollmentException(id, body, { scopeRevision, signal: controller.signal });
    } catch {
      // A write may have committed before the response was lost.
    }
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (active.current === controller) {
        active.current = null;
        setState({ kind: "denied" });
      }
      onAccessError(result.error);
      return;
    }
    if (active.current !== controller) return;
    active.current = null;

    if (result.ok) {
      const data = result.data;
      if (data.scopeRevision === scopeRevision && data.id === id && data.siteId === siteId &&
          (!body || (data.revision !== body.revision && data.reason === body.reason && data.retry === body.retry &&
            data.ownerId === (body.reason === null ? null : principal.id)))) {
        current.current = data;
        setState({ kind: "ready", data });
        return;
      }
    } else if (result.error.status === 409) {
      setState({ kind: "stale" });
      return;
    } else if (result.error.status === 404) {
      setState({ kind: "missing" });
      return;
    }
    setState({ kind: body ? "unconfirmed" : "unavailable" });
  }, [id, siteId, inventory, session, supported, scopeRevision, principal.id, onAccessError]);

  useLayoutEffect(() => {
    void query(null);
    return () => {
      const controller = active.current;
      active.current = null;
      current.current = null;
      controller?.abort();
    };
  }, [query]);

  return { state, query };
}

export type ExceptionHistoryState =
  | { kind: "closed" | "loading" | "unavailable" | "mismatch" | "denied" }
  | { kind: "ready"; data: EnrollmentExceptionHistory };

export function useExceptionHistory(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  detail: EnrollmentException | null, onAccessError: (error: InventoryError) => void,
) {
  const [state, setState] = useState<ExceptionHistoryState>({ kind: "closed" });
  const active = useRef<AbortController | null>(null);
  const { id, siteId } = row;
  const { scopeRevision } = session;
  const supported = detail !== null && session.enrollmentExceptionHistorySupported === true &&
    !!inventory.enrollmentExceptionHistory && canManageEnrollmentException(inventory, session, row) &&
    detail.scopeRevision === scopeRevision && detail.id === id && detail.siteId === siteId;

  const cancel = useCallback(() => {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }, []);

  const close = useCallback(() => {
    cancel();
    setState({ kind: "closed" });
  }, [cancel]);

  const read = useCallback(async () => {
    if (!supported || !detail || !inventory.enrollmentExceptionHistory || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });

    let result: InventoryResult<EnrollmentExceptionHistory> = UNAVAILABLE;
    try {
      result = await inventory.enrollmentExceptionHistory(id, { scopeRevision, signal: controller.signal });
    } catch {
      // Retry requires another explicit request.
    }
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (active.current === controller) {
        active.current = null;
        setState({ kind: "denied" });
      }
      // The parent applies access errors only to the session that started the request.
      onAccessError(result.error);
      return;
    }
    if (active.current !== controller) return;
    active.current = null;
    if (!result.ok) {
      setState({ kind: "unavailable" });
      return;
    }
    const { data } = result;
    setState(data.scopeRevision === scopeRevision && data.id === id && data.siteId === siteId &&
      data.revision === detail.revision ? { kind: "ready", data } : { kind: "mismatch" });
  }, [supported, detail, inventory, id, siteId, scopeRevision, session, onAccessError]);

  useLayoutEffect(() => {
    close();
    return cancel;
  }, [read, close, cancel]);

  return { state, supported, close, read };
}

export function matchesEnrollmentReview(
  review: EnrollmentReview,
  organizationId: string,
  row: Pick<OnboardingItem, "id" | "siteId">,
  command: EnrollmentReviewCommand | null,
  principalId: string,
) {
  return review.id === row.id && review.siteId === row.siteId && review.organizationId === organizationId &&
    fingerprintPattern.test(review.spkiSha256) && fingerprintPattern.test(review.revision) &&
    (!command || (review.spkiSha256 === command.spkiSha256 && review.revision !== command.revision &&
      review.state === (command.action === "approve" ? "approved" : "revoked") && review.actor === principalId));
}

export function enrollmentReviewCommand(
  review: EnrollmentReview,
  action: EnrollmentReviewCommand["action"],
  input: string,
  confirmed: boolean,
): EnrollmentReviewCommand | null {
  if (action === "approve") {
    if (review.state !== "pending" || !fingerprintPattern.test(input) || input !== review.spkiSha256) return null;
    return { action, revision: review.revision, spkiSha256: input };
  }
  if (review.state !== "approved" || !confirmed) return null;
  return { action, revision: review.revision, spkiSha256: review.spkiSha256 };
}

export const staleEnrollmentSessionMessage =
  "로그인 세션이 변경되었습니다. 페이지를 새로고침한 뒤 등록 검토를 다시 확인해 주세요.";

type ReviewState =
  | { kind: "loading" | "missing" | "unavailable" | "unconfirmed" | "mismatch" | "stale" | "stale-session" | "invalid" | "denied" }
  | { kind: "ready"; review: EnrollmentReview };

export function useEnrollmentReview(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  onAccessError: (error: InventoryError) => void,
  sessionRevision?: string, onWriteAccessError = onAccessError,
) {
  const [state, setState] = useState<ReviewState>({ kind: "loading" });
  const [version, setVersion] = useState(0);
  const active = useRef<AbortController | null>(null);
  const write = useRef({ sessionRevision, onWriteAccessError });
  const activeWrite = useRef<AbortController | null>(null);
  const stale = useRef<string | undefined>(undefined);
  const [staleRevision, setStaleRevision] = useState<string>();

  useLayoutEffect(() => {
    if (write.current.sessionRevision !== sessionRevision && activeWrite.current) {
      const controller = activeWrite.current;
      activeWrite.current = null;
      active.current = null;
      controller.abort();
      setState({ kind: "unconfirmed" });
    }
    write.current = { sessionRevision, onWriteAccessError };
  }, [sessionRevision, onWriteAccessError]);

  const { id, siteId } = row;
  const { scopeRevision, organization, principal } = session;
  const supported = canReviewEnrollment(inventory, session, row);

  const query = useCallback(async (body: EnrollmentReviewCommand | null) => {
    if (active.current || !supported || !inventory.enrollmentReview) return;
    const { sessionRevision, onWriteAccessError } = write.current;
    if (body && (!validSessionRevision(sessionRevision) || stale.current === sessionRevision)) return;
    const controller = new AbortController();
    if (body) activeWrite.current = controller;
    active.current = controller;
    setVersion(current => current + 1);
    setState({ kind: "loading" });
    let result: EnrollmentReviewResult = UNAVAILABLE;
    try {
      const options = { scopeRevision, signal: controller.signal, ...(body ? { sessionRevision } : {}) };
      result = await inventory.enrollmentReview(id, body, options);
    } catch {
      // A write may have reached the server even if its response was lost.
    }
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (activeWrite.current === controller) activeWrite.current = null;
      (body ? onWriteAccessError : onAccessError)(result.error);
      if (active.current === controller) setState({ kind: "denied" });
      return;
    }
    if (active.current !== controller) return;
    active.current = null;
    activeWrite.current = null;
    if (body && !result.ok && result.error.status === 409 && result.error.code === "stale-session") {
      stale.current = sessionRevision;
      setStaleRevision(sessionRevision);
      setState({ kind: "stale-session" });
      return;
    }
    if (result.ok) {
      const matches = matchesEnrollmentReview(result.data, organization.id, { id, siteId }, body, principal.id);
      setState(matches ? { kind: "ready", review: result.data } : { kind: body ? "unconfirmed" : "mismatch" });
    } else {
      switch (result.error.code) {
        case "not-found": setState({ kind: "missing" }); break;
        case "stale-enrollment-review": setState({ kind: "stale" }); break;
        case "invalid-enrollment-review": setState({ kind: "invalid" }); break;
        default: setState({ kind: body ? "unconfirmed" : "unavailable" });
      }
    }
  }, [id, siteId, inventory, supported, scopeRevision, organization.id, principal.id, onAccessError]);

  useLayoutEffect(() => {
    void query(null);
    return () => {
      const controller = active.current;
      active.current = null;
      activeWrite.current = null;
      controller?.abort();
    };
  }, [query]);

  const staleSession = staleRevision !== undefined && staleRevision === sessionRevision;
  return { state, query, version, staleSession, canWrite: validSessionRevision(sessionRevision) && !staleSession };
}

export function canProveEnrollment(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem, review: EnrollmentReview,
) {
  return !!inventory.enrollmentProof && session.enrollmentProofSupported === true &&
    canReviewEnrollment(inventory, session, row) && review.state === "approved" &&
    matchesEnrollmentReview(review, session.organization.id, row, null, session.principal.id);
}

export function enrollmentProofMessage(proof: EnrollmentProof): string {
  return JSON.stringify([
    "rete-enrollment-proof-v1", proof.organizationId, proof.siteId, proof.id,
    proof.revision, proof.nonce, proof.expiresAt,
  ]);
}

export function enrollmentProofVerification(
  proof: EnrollmentProof, publicKey: string, signature: string,
): EnrollmentProofCommand | null {
  // Canonical base64url includes zero padding bits in the last character.
  if (proof.state !== "pending" || !proof.nonce || publicKey.length !== 59 || signature.length !== 86 ||
      !/^[A-Za-z0-9_-]{58}[AEIMQUYcgkosw048]$/.test(publicKey) ||
      !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature)) return null;
  return { action: "verify", revision: proof.revision, nonce: proof.nonce, publicKey, signature };
}

function isProofTime(value: string | null): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

function matchesEnrollmentProof(proof: EnrollmentProof, review: EnrollmentReview, body: EnrollmentProofCommand | null) {
  if (proof.id !== review.id || proof.siteId !== review.siteId || proof.organizationId !== review.organizationId ||
      proof.revision !== review.revision) return false;
  switch (proof.state) {
    case "none":
      return body === null && proof.nonce === null && proof.expiresAt === null && proof.verifiedAt === null;
    case "pending":
      return body?.action !== "verify" && typeof proof.nonce === "string" && fingerprintPattern.test(proof.nonce) &&
        isProofTime(proof.expiresAt) && proof.verifiedAt === null;
    case "verified":
      return body?.action !== "challenge" && proof.nonce === null && proof.expiresAt === null &&
        isProofTime(proof.verifiedAt);
    default: return false;
  }
}

export type EnrollmentProofState =
  | { kind: "loading" | "missing" | "unavailable" | "unconfirmed" | "stale" | "invalid" | "denied" }
  | { kind: "stale-session"; revision: string }
  | { kind: "ready"; proof: EnrollmentProof };

export function createEnrollmentProofRequest(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem, review: EnrollmentReview,
  publish: (state: EnrollmentProofState) => void, onAccessError: (error: InventoryError) => void,
  sessionRevision?: string,
) {
  let active: AbortController | null = null;
  let closed = false;
  let writing = false;
  let staleRevision: string | undefined;
  let onWriteAccessError = onAccessError;
  let state: EnrollmentProofState = { kind: "loading" };

  function update(next: EnrollmentProofState) {
    state = next;
    publish(next);
  }

  return {
    setSessionRevision(revision: string | undefined, reportAccessError = onAccessError) {
      if (sessionRevision !== revision && active && writing) {
        const controller = active;
        active = null;
        writing = false;
        controller.abort();
        update({ kind: "unconfirmed" });
      }
      sessionRevision = revision;
      onWriteAccessError = reportAccessError;
    },
    close() {
      closed = true;
      active?.abort();
      active = null;
    },
    async query(body: EnrollmentProofCommand | null) {
      if (closed || active || state.kind === "denied" || !inventory.enrollmentProof ||
          !canProveEnrollment(inventory, session, row, review)) return;
      const revision = sessionRevision;
      const reportAccessError = body ? onWriteAccessError : onAccessError;
      if (body && (!validSessionRevision(revision) || staleRevision === revision || state.kind !== "ready" ||
          body.revision !== review.revision ||
          (body.action === "verify" && (body.nonce !== state.proof.nonce ||
            !enrollmentProofVerification(state.proof, body.publicKey, body.signature))))) return;

      const controller = new AbortController();
      active = controller;
      writing = body !== null;
      update({ kind: "loading" });
      let result: EnrollmentProofResult = UNAVAILABLE;
      try {
        const options = {
          scopeRevision: session.scopeRevision, signal: controller.signal, ...(body ? { sessionRevision: revision } : {}),
        };
        result = await inventory.enrollmentProof(row.id, body, options);
      } catch {
        // A POST can commit before its response is lost.
      }
      if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
        // The parent only applies access errors to the session that started the request.
        if (active === controller) {
          active = null;
          writing = false;
          update({ kind: "denied" });
        }
        reportAccessError(result.error);
        return;
      }
      if (active !== controller) return;
      active = null;
      writing = false;
      if (body && revision !== undefined && !result.ok &&
          result.error.status === 409 && result.error.code === "stale-session") {
        staleRevision = revision;
        update({ kind: "stale-session", revision });
        return;
      }
      if (result.ok && matchesEnrollmentProof(result.data, review, body)) {
        update({ kind: "ready", proof: result.data });
        return;
      }
      const code = result.ok ? null : result.error.code;
      switch (code) {
        case "not-found": update({ kind: "missing" }); break;
        case "stale-enrollment-proof": update({ kind: "stale" }); break;
        case "invalid-enrollment-proof": update({ kind: "invalid" }); break;
        default: update({ kind: body ? "unconfirmed" : "unavailable" });
      }
    },
  };
}

export const ENROLLMENT_CODE_LIFETIME = 600_000;

export function enrollmentCodeRequest(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  review: EnrollmentReview, proof: EnrollmentProof,
): EnrollmentCodeRequest | null {
  return inventory.issueEnrollmentCode ? enrollmentCodeBinding(inventory, session, row, review, proof) : null;
}

export function enrollmentCodeBinding(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  review: EnrollmentReview, proof: EnrollmentProof,
): EnrollmentCodeRequest | null {
  if (session.enrollmentCodeSupported !== true ||
      !canProveEnrollment(inventory, session, row, review) || proof.state !== "verified" ||
      !matchesEnrollmentProof(proof, review, null) || proof.verifiedAt === null) return null;
  return { revision: proof.revision, verifiedAt: proof.verifiedAt };
}

export type EnrollmentCodeStatusState =
  | { kind: "idle" | "loading" | "failed" | "denied" }
  | { kind: "ready"; data: EnrollmentCodeStatus };

export function createEnrollmentCodeStatusRead(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  review: EnrollmentReview, proof: EnrollmentProof, publish: (state: EnrollmentCodeStatusState) => void,
  onAccessError: (error: InventoryError) => void,
) {
  let active: AbortController | null = null;
  let closed = false;

  return {
    close() {
      closed = true;
      const controller = active;
      active = null;
      controller?.abort();
    },
    async read() {
      if (closed || active || !inventory.enrollmentCodeStatus) return;
      const binding = enrollmentCodeBinding(inventory, session, row, review, proof);
      if (!binding) return;

      const controller = new AbortController();
      active = controller;
      const { scopeRevision } = session;
      publish({ kind: "loading" });
      let result: InventoryResult<EnrollmentCodeStatus> = UNAVAILABLE;
      try {
        result = await inventory.enrollmentCodeStatus(row.id, { scopeRevision, signal: controller.signal });
      } catch {
        // A retry requires another explicit request.
      }
      if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
        if (active === controller) {
          active = null;
          closed = true;
          publish({ kind: "denied" });
        }
        onAccessError(result.error);
        return;
      }
      if (active !== controller) return;
      active = null;
      const data = result.ok ? result.data : null;
      if (data && data.scopeRevision === scopeRevision && data.id === row.id &&
          data.organizationId === session.organization.id && data.siteId === row.siteId &&
          data.revision === binding.revision && data.verifiedAt === binding.verifiedAt) {
        publish({ kind: "ready", data });
      } else {
        publish({ kind: "failed" });
      }
    },
  };
}

export function enrollmentCodeWindow(start: string, now: number): boolean {
  const age = now - Date.parse(start);
  return age >= 0 && age < ENROLLMENT_CODE_LIFETIME;
}

export type EnrollmentCodeState =
  | { kind: "idle" | "issuing" | "failed" | "cleared" | "stale-session" }
  | { kind: "visible"; data: EnrollmentCode };

export function createEnrollmentCodeIssue(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  review: EnrollmentReview, proof: EnrollmentProof, publish: (state: EnrollmentCodeState) => void,
  onAccessError: (error: InventoryError) => void, now = Date.now, sessionRevision?: string,
) {
  let attempted = false;
  let closed = false;
  let active: AbortController | null = null;

  function abort() {
    const controller = active;
    active = null;
    controller?.abort();
  }

  return {
    close() {
      closed = true;
      abort();
    },
    hide() {
      if (!attempted || closed) return;
      abort();
      publish({ kind: "cleared" });
    },
    async issue() {
      const body = enrollmentCodeRequest(inventory, session, row, review, proof);
      if (closed || attempted || !inventory.issueEnrollmentCode ||
          !validSessionRevision(sessionRevision) || !body || !enrollmentCodeWindow(body.verifiedAt, now())) return;

      attempted = true;
      const controller = new AbortController();
      active = controller;
      publish({ kind: "issuing" });
      let result: EnrollmentCodeResult = UNAVAILABLE;
      try {
        result = await inventory.issueEnrollmentCode(row.id, body, {
          scopeRevision: session.scopeRevision, signal: controller.signal, sessionRevision,
        });
      } catch {
        // A lost response may follow a committed issue. Require a fresh proof.
      }
      if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
      if (active !== controller) return;
      active = null;
      if (!result.ok && result.error.status === 409 && result.error.code === "stale-session") {
        closed = true;
        publish({ kind: "stale-session" });
        return;
      }
      const data = result.ok ? result.data : null;
      if (data && data.id === row.id && data.organizationId === session.organization.id &&
          data.siteId === row.siteId && data.revision === body.revision && data.verifiedAt === body.verifiedAt &&
          /^[0-9a-f]{32}$(?![\s\S])/.test(data.code) &&
          isProofTime(data.issuedAt) && isProofTime(data.expiresAt) &&
          enrollmentCodeWindow(body.verifiedAt, Date.parse(data.issuedAt)) &&
          enrollmentCodeWindow(data.issuedAt, now()) &&
          Date.parse(data.expiresAt) - Date.parse(data.issuedAt) === ENROLLMENT_CODE_LIFETIME) {
        publish({ kind: "visible", data });
      } else {
        publish({ kind: "failed" });
      }
    },
  };
}
