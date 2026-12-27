import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type {
  EnrollmentReview, EnrollmentReviewCommand, EnrollmentReviewResult, Inventory, InventoryError,
  InventoryResult, ManagementSession, OnboardingItem, OnboardingPage, OnboardingQuery,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

export type OnboardingReader = Pick<Inventory, "listOnboarding" | "enrollmentReview">;

const ONBOARDING_PAGE_SIZE = 20;
const EMPTY_FILTERS: Omit<OnboardingQuery, "cursor"> = { q: "", site: null, stage: null };
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function scopeOnboardingPage(
  page: OnboardingPage,
  session: ManagementSession,
  cursors: readonly (string | null)[] = [null],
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
  });
  const { filters, cursors, version } = request;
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
    return result?.ok ? scopeOnboardingPage(result.data, session, cursors) : result ?? UNAVAILABLE;
  }, [inventory, session, filters, cursor, cursors, onAccessError]);

  const state = useLoad(String(version), read);
  const failure = state.kind === "error" ? state.error : null;

  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  function apply(next: Omit<OnboardingQuery, "cursor">) {
    setRequest(current => ({ filters: next, cursors: [null], version: current.version + 1 }));
  }
  function previous() {
    if (!page || cursors.length === 1) return;
    setRequest({ filters, cursors: cursors.slice(0, -1), version: version + 1 });
  }
  function next() {
    if (!page?.nextCursor) return;
    setRequest({ filters, cursors: [...cursors, page.nextCursor], version: version + 1 });
  }
  return {
    page, failure, filters, apply, previous, next,
    pageNumber: cursors.length,
    reset: () => apply(EMPTY_FILTERS),
    first: () => apply(filters),
  };
}

const fingerprintPattern = /^[0-9a-f]{64}$(?![\s\S])/;

export function canReviewEnrollment(inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem) {
  return !!inventory.enrollmentReview && session.enrollmentReviewSupported === true &&
    session.principal.role === "admin" && session.permissions.organization &&
    row.stage === "planned" && row.generation === null && session.scope.sites.some(site => site.id === row.siteId);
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

type ReviewState =
  | { kind: "loading" | "missing" | "unavailable" | "unconfirmed" | "mismatch" | "stale" | "invalid" | "denied" }
  | { kind: "ready"; review: EnrollmentReview };

export function useEnrollmentReview(
  inventory: OnboardingReader, session: ManagementSession, row: OnboardingItem,
  onAccessError: (error: InventoryError) => void,
) {
  const [state, setState] = useState<ReviewState>({ kind: "loading" });
  const [version, setVersion] = useState(0);
  const active = useRef<AbortController | null>(null);
  const { id, siteId } = row;
  const { scopeRevision, organization, principal } = session;
  const supported = canReviewEnrollment(inventory, session, row);

  const query = useCallback(async (body: EnrollmentReviewCommand | null) => {
    if (active.current || !supported || !inventory.enrollmentReview) return;
    const controller = new AbortController();
    active.current = controller;
    setVersion(current => current + 1);
    setState({ kind: "loading" });
    let result: EnrollmentReviewResult = UNAVAILABLE;
    try {
      result = await inventory.enrollmentReview(id, body, { scopeRevision, signal: controller.signal });
    } catch {
      // A write may have reached the server even if its response was lost.
    }
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
      if (active.current === controller) setState({ kind: "denied" });
      return;
    }
    if (active.current !== controller) return;
    active.current = null;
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
      controller?.abort();
    };
  }, [query]);

  return { state, query, version };
}
