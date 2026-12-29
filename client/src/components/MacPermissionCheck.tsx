import { useEffect, useId, useRef, useState } from "react";
import { t, useLang } from "../lib/i18n";
import type { MacPermissionResult } from "../lib/macPermissionDelta";
import { macPermissionReadiness } from "../lib/macPermissionReadiness";
import { projectMacPermissionRecheck, type MacPermissionSample } from "../lib/macPermissionReport";
import "./macPermissionCheck.css";

type PermissionPane = keyof MacPermissionResult;
const deltaMessage = {
  passed: "macPermission.deltaPassed",
  unknown: "macPermission.deltaUnknown",
  same: "macPermission.deltaSame",
} as const;
const readinessCopy = {
  en: {
    viewing: { passed: "Viewing prerequisite passed.", unknown: "Viewing prerequisite unconfirmed." },
    input: {
      passed: "Remote input prerequisite passed.",
      unknown: "Remote input prerequisite unconfirmed.",
      restricted: "Remote input restricted by viewing-only mode.",
    },
    unknown: "An unconfirmed result does not establish a denial or a need to restart.",
    usage: "Actual screen capture and remote input were not tested.",
  },
  ko: {
    viewing: { passed: "시청에 필요한 권한 점검을 통과했습니다.", unknown: "시청에 필요한 권한은 미확인 상태입니다." },
    input: {
      passed: "원격 입력에 필요한 권한 점검을 통과했습니다.",
      unknown: "원격 입력에 필요한 권한은 미확인 상태입니다.",
      restricted: "화면 보기 전용 모드에서 원격 입력이 제한됩니다.",
    },
    unknown: "미확인 결과만으로는 권한 거부 여부나 앱 재실행 필요 여부를 알 수 없습니다.",
    usage: "실제 화면 캡처와 원격 입력은 확인하지 않았습니다.",
  },
} as const;

type CheckState =
  | { kind: "idle" | "checking" | "unavailable" }
  | ({ kind: "complete" } & ReturnType<typeof projectMacPermissionRecheck>);

export function MacPermissionCheck({ check, viewOnly, onReview }: {
  check: () => Promise<MacPermissionResult | null>;
  viewOnly: boolean;
  onReview?: (pane: PermissionPane) => Promise<void>;
}) {
  const lang = useLang();
  const titleId = useId();
  const pending = useRef<symbol | null>(null);
  const lastResult = useRef<MacPermissionSample | null>(null);
  const pendingReview = useRef<{ superseded: boolean } | null>(null);
  const [state, setState] = useState<CheckState>({ kind: "idle" });
  const [reviewing, setReviewing] = useState(false);
  const [reviewFailed, setReviewFailed] = useState(false);

  useEffect(() => () => {
    pending.current = null;
    lastResult.current = null;
    pendingReview.current = null;
  }, []);

  async function runCheck() {
    if (pending.current !== null) return;
    const previous = lastResult.current;
    lastResult.current = null;
    const request = Symbol();
    pending.current = request;
    if (pendingReview.current) pendingReview.current.superseded = true;
    setReviewFailed(false);
    setState({ kind: "checking" });

    let permissions: MacPermissionResult | null;
    try {
      permissions = await check();
    } catch {
      permissions = null;
    }
    if (pending.current !== request) return;
    pending.current = null;
    if (!permissions) {
      setState({ kind: "unavailable" });
      return;
    }
    const current = { permissions: { screen: permissions.screen, input: permissions.input }, checkedAt: new Date() };
    if (!previous || current.checkedAt > previous.checkedAt) lastResult.current = current;
    setState({ kind: "complete", ...projectMacPermissionRecheck(previous, current) });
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
  const copy = readinessCopy[lang];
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
                {(!permissions?.screen || !permissions?.input) && <div>{copy.unknown}</div>}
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
                          {t(state.permissions[kind] ? "macPermission.passed" : "macPermission.unknown")}
                        </span>
                        {state.delta && (
                          <div className="row-desc" data-testid={`mac-permission-delta-${kind}`}>
                            {t(deltaMessage[state.delta[kind]])}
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
