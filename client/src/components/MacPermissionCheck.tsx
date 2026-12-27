import { useEffect, useId, useRef, useState } from "react";
import { t, useLang } from "../lib/i18n";
import "./macPermissionCheck.css";

type Permissions = { screen: boolean; input: boolean };
type CheckState =
  | { kind: "idle" | "checking" | "unavailable" }
  | { kind: "complete"; permissions: Permissions; checkedAt: Date };

export function MacPermissionCheck({ check, viewOnly }: {
  check: () => Promise<Permissions | null>;
  viewOnly: boolean;
}) {
  const lang = useLang();
  const titleId = useId();
  const pending = useRef<symbol | null>(null);
  const [state, setState] = useState<CheckState>({ kind: "idle" });

  useEffect(() => () => { pending.current = null; }, []);

  async function runCheck() {
    if (pending.current !== null) return;
    const request = Symbol();
    pending.current = request;
    setState({ kind: "checking" });

    let permissions: Permissions | null;
    try {
      permissions = await check();
    } catch {
      permissions = null;
    }
    if (pending.current !== request) return;
    pending.current = null;
    setState(permissions
      ? { kind: "complete", permissions, checkedAt: new Date() }
      : { kind: "unavailable" });
  }

  const checking = state.kind === "checking";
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
                        {!state.permissions[kind] && <div className="row-desc">{t(`macPermission.${kind}Hint`)}</div>}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
