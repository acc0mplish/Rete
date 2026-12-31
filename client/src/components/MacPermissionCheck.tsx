import { useEffect, useId, useRef, useState } from "react";
import { t, useLang } from "../lib/i18n";
import { parseMacPermissionResult, type MacPermissionResult } from "../lib/macPermissionDelta";
import { macPermissionReadiness } from "../lib/macPermissionReadiness";
import { projectMacPermissionRecheck, type MacPermissionSample } from "../lib/macPermissionReport";
import { macPermissionCopy } from "./macPermissionCopy";
import "./macPermissionCheck.css";

type PermissionPane = "screen" | "input";
const deltaMessage = {
  passed: "macPermission.deltaPassed",
  unknown: "macPermission.deltaUnknown",
  same: "macPermission.deltaSame",
} as const;
type CheckState =
  | { kind: "idle" | "checking" | "unavailable" }
  | ({ kind: "complete"; previousScreenDenied: boolean } & ReturnType<typeof projectMacPermissionRecheck>);

export function MacPermissionCheck({ check, viewOnly, onReview }: {
  check: () => Promise<MacPermissionResult | null>;
  viewOnly: boolean;
  onReview?: (pane: PermissionPane) => Promise<void>;
}) {
  const lang = useLang();
  const titleId = useId();
  const pending = useRef<symbol | null>(null);
  const pendingPrevious = useRef<MacPermissionSample | null>(null);
  const lastResult = useRef<MacPermissionSample | null>(null);
  const pendingReview = useRef<{ superseded: boolean } | null>(null);
  const [state, setState] = useState<CheckState>({ kind: "idle" });
  const [reviewing, setReviewing] = useState(false);
  const [reviewFailed, setReviewFailed] = useState(false);

  useEffect(() => () => {
    pending.current = null;
    pendingPrevious.current = null;
    lastResult.current = null;
    pendingReview.current = null;
  }, []);

  useEffect(() => {
    function invalidate() {
      pending.current = null;
      const previous = pendingPrevious.current;
      pendingPrevious.current = null;
      if (previous) lastResult.current = previous;
      setState((current) => (current.kind === "idle" ? current : { kind: "idle" }));
    }
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") invalidate();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", invalidate);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", invalidate);
    };
  }, []);

  async function runCheck() {
    if (pending.current !== null) return;
    const previous = lastResult.current;
    lastResult.current = null;
    pendingPrevious.current = previous;
    const request = Symbol();
    pending.current = request;
    if (pendingReview.current) pendingReview.current.superseded = true;
    setReviewFailed(false);
    setState({ kind: "checking" });

    let permissions: MacPermissionResult | null;
    try {
      permissions = parseMacPermissionResult(await check());
    } catch {
      permissions = null;
    }
    if (pending.current !== request) return;
    pending.current = null;
    pendingPrevious.current = null;
    if (!permissions) {
      setState({ kind: "unavailable" });
      return;
    }
    const current = { permissions, checkedAt: new Date() };
    if (!previous || current.checkedAt > previous.checkedAt) lastResult.current = current;
    setState({
      kind: "complete",
      previousScreenDenied: previous?.permissions.screenDenied === true,
      ...projectMacPermissionRecheck(previous, current),
    });
  }

  async function runReview(pane: PermissionPane) {
    if (!onReview || pending.current || pendingReview.current ||
        state.kind !== "complete" || state.permissions[pane]) return;
    const request = { superseded: false };
    pendingReview.current = request;
    setReviewing(true);
    setReviewFailed(false);

    let failed = false;
    try {
      await onReview(pane);
    } catch {
      failed = true;
    }
    if (pendingReview.current !== request) return;
    pendingReview.current = null;
    setReviewing(false);
    if (!request.superseded) setReviewFailed(failed);
  }

  const checking = state.kind === "checking";
  const permissions = state.kind === "complete" ? state.permissions : null;
  const readiness = macPermissionReadiness(permissions, viewOnly);
  const screenDenied = readiness.viewing === "denied";
  const copy = macPermissionCopy[lang];

  function resultDelta(kind: PermissionPane, report: Extract<CheckState, { kind: "complete" }>) {
    const delta = report.delta?.[kind];
    if (!delta) return null;
    if (delta === "denied") return copy.denial.delta;
    if (kind === "screen" && report.previousScreenDenied && delta !== "same") {
      return copy.denial[delta];
    }
    return t(deltaMessage[delta]);
  }
  return (
    <section className="group" aria-labelledby={titleId}>
      <h2 className="group-title" id={titleId}>{t("macPermission.title")}</h2>
      <div className="rows">
        <div className="row stack mac-permission">
          <div className="row-text">
            <div className="row-desc">{t("macPermission.scope")}</div>
            {viewOnly && <div className="row-desc">{t("macPermission.viewOnly")}</div>}
          </div>
          <button
            className="ghost-btn small mac-permission-button"
            type="button"
            data-testid="mac-permission-check"
            disabled={checking}
            onClick={runCheck}
          >
            {t("macPermission.action")}
          </button>
          <div className="mac-permission-status" role="status" aria-atomic="true">
            {checking && <div className="row-desc">{t("macPermission.checking")}</div>}
            {state.kind === "unavailable" && <div className="row-desc">{t("macPermission.unavailable")}</div>}
            {(state.kind === "complete" || state.kind === "unavailable") && (
              <div className="row-desc mac-permission-readiness">
                <div data-testid="mac-permission-viewing-readiness">{copy.viewing[readiness.viewing]}</div>
                <div data-testid="mac-permission-input-readiness">{copy.input[readiness.input]}</div>
                <div data-testid="mac-permission-usage">{copy.usage}</div>
                {!screenDenied && (!permissions?.screen || !permissions?.input) && <div>{copy.unknown}</div>}
              </div>
            )}
            {state.kind === "complete" && (
              <div data-testid="mac-permission-result">
                <div className="row-desc">
                  {t("macPermission.checkedAt")}{" "}
                  <time dateTime={state.checkedAt.toISOString()}>
                    {state.checkedAt.toLocaleString(lang)}
                  </time>
                </div>
                <dl className="mac-permission-results">
                  {(["screen", "input"] as const).map((kind) => (
                    <div key={kind}>
                      <dt className="row-title">{t(`macPermission.${kind}`)}</dt>
                      <dd>
                        <span className={`row-status ${state.permissions[kind] ? "good" : "warn"}`}>
                          {kind === "screen" && screenDenied
                            ? copy.denial.status
                            : t(state.permissions[kind] ? "macPermission.passed" : "macPermission.unknown")}
                        </span>
                        {kind === "screen" && screenDenied && (
                          <div className="row-desc" data-testid="mac-screen-denial">{copy.denial.message}</div>
                        )}
                        {state.delta && (
                          <div className="row-desc" data-testid={`mac-permission-delta-${kind}`}>
                            {resultDelta(kind, state)}
                          </div>
                        )}
                        {!state.permissions[kind] && <div className="row-desc">{t(`macPermission.${kind}Hint`)}</div>}
                        {onReview && !state.permissions[kind] && (
                          <button
                            className="ghost-btn small mac-permission-button mac-permission-review-button"
                            type="button"
                            data-testid={`mac-review-${kind}`}
                            disabled={reviewing}
                            onClick={() => runReview(kind)}
                          >
                            {t(kind === "screen" ? "macPermission.reviewScreen" : "macPermission.reviewInput")}
                          </button>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
                {onReview && (!state.permissions.screen || !state.permissions.input) && (
                  <div className="row-desc mac-permission-review-hint">{t("macPermission.reviewHint")}</div>
                )}
                {onReview && reviewFailed && <div className="row-desc">{t("macPermission.reviewFailed")}</div>}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
