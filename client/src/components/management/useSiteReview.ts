import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Inventory, SiteReview, SiteReviewAccess, SiteReviewResult } from "./contracts.ts";

type ReviewAction = Parameters<NonNullable<Inventory["reviewSite"]>>[1]["action"];

export type SiteReviewState =
  | { readonly kind: "loading" }
  | { readonly kind: "saving" }
  | { readonly kind: "ready"; readonly review: SiteReview }
  | { readonly kind: "error"; readonly status: number };

export function useSiteReview(siteId: string, { inventory, scopeRevision, onAccessError }: SiteReviewAccess) {
  const [state, setState] = useState<SiteReviewState>({ kind: "loading" });
  const pending = useRef<AbortController | null>(null);
  const run = useCallback(async (body?: { action: ReviewAction; revision: string }) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState({ kind: body ? "saving" : "loading" });
    const request = { signal: controller.signal, scopeRevision };
    let result: SiteReviewResult | undefined;
    try {
      result = body
        ? await inventory.reviewSite?.(siteId, body, request)
        : await inventory.getSiteReview?.(siteId, request);
    } catch {
      // A failed write may have committed. Recover with a fresh read.
    }
    const error = result?.ok === false ? result.error : undefined;
    if (error?.status === 401 || error?.status === 403) onAccessError(error);
    if (pending.current !== controller || controller.signal.aborted) return;
    pending.current = null;
    if (result?.ok && result.data.siteId === siteId) {
      setState({ kind: "ready", review: result.data });
    } else {
      setState({ kind: "error", status: error?.status ?? 503 });
    }
  }, [inventory, onAccessError, scopeRevision, siteId]);

  useLayoutEffect(() => {
    void run();
    return () => {
      const controller = pending.current;
      pending.current = null;
      controller?.abort();
    };
  }, [run]);

  return {
    state,
    reload: () => { if (state.kind === "error") void run(); },
    submit: (action: ReviewAction) => {
      if (state.kind === "ready") void run({ action, revision: state.review.revision });
    },
  };
}
