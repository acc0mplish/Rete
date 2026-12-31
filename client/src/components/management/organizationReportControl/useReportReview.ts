import { useLayoutEffect, useRef, useState } from "react";
import {
  changeReport, inspectReport, type ReportBinding, type ReportObservation,
} from "../../../../management/organizationReportControl/synthetic/transport.ts";

type ReviewState =
  | { kind: "closed" | "inspecting" | "saving" | "failed" | "missing" | "unknown" | "ended" }
  | { kind: "ready" | "confirm"; prior: ReportObservation };

export type ReportTarget = {
  binding: ReportBinding;
  isCurrent: () => boolean;
  detailSuspended: boolean;
  onVerified: () => void;
  onRefresh: (reason: "committed" | "conflict") => void;
  onEnded: () => void;
};

export function useReportReview({ binding, isCurrent, detailSuspended, onVerified, onRefresh, onEnded }: ReportTarget) {
  const [state, setState] = useState<ReviewState>({ kind: "closed" });
  const current = useRef(state);
  const active = useRef<AbortController | null>(null);

  function publish(next: ReviewState) {
    current.current = next;
    setState(next);
  }

  function abort() {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }

  useLayoutEffect(() => abort, []);

  async function run(prior?: ReportObservation) {
    if (active.current || !isCurrent()) return;
    const controller = new AbortController();
    active.current = controller;
    const isActive = () => active.current === controller && isCurrent();
    publish({ kind: prior ? "saving" : "inspecting" });
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const observation = prior
        ? await changeReport(prior.suspended ? "resume" : "suspend", prior, signal)
        : await inspectReport(binding, signal);
      if (!isActive()) return;
      signal.throwIfAborted();
      if (prior) {
        if (observation.generation !== prior.generation || observation.suspended === prior.suspended ||
            observation.revision === prior.revision) throw { status: 0 };
        publish({ kind: "closed" });
        onRefresh("committed");
      } else if (observation.suspended !== detailSuspended) {
        publish({ kind: "closed" });
        onRefresh("conflict");
      } else {
        onVerified();
        publish({ kind: "ready", prior: observation });
      }
    } catch (error) {
      if (!isActive()) return;
      const status = error && typeof error === "object" && "status" in error ? error.status : 0;
      if (status === 401 || status === 403) {
        publish({ kind: "ended" });
        onEnded();
      } else if (status === 409) {
        publish({ kind: "closed" });
        onRefresh("conflict");
      } else if (status === 404) {
        publish({ kind: "missing" });
      } else {
        publish({ kind: prior && status !== 400 ? "unknown" : "failed" });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return {
    state,
    inspect: () => {
      const { kind } = current.current;
      if (kind === "closed" || kind === "failed") void run();
    },
    select: () => {
      const review = current.current;
      if (review.kind === "ready" && isCurrent()) publish({ kind: "confirm", prior: review.prior });
    },
    confirm: () => {
      const review = current.current;
      if (review.kind === "confirm") void run(review.prior);
    },
    cancel: () => {
      const { kind } = current.current;
      if (kind !== "ready" && kind !== "confirm" && kind !== "inspecting") return;
      abort();
      publish({ kind: "closed" });
    },
  };
}
