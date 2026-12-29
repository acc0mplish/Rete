import { invoke } from "@tauri-apps/api/core";
import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Lang } from "../lib/i18n";
import { requestOtpPanel } from "../lib/otpPanel";
import { OtpLockContext } from "./otpLockContext";
import "./otpPanel.css";

const noSnapshot = () => null;
const noSubscription = () => () => {};

export default function OtpPolicyStatus({ lang, policy }: { lang: Lang; policy: "allow" | "deny" }) {
  const lock = useContext(OtpLockContext);
  const snapshot = useSyncExternalStore(
    lock?.subscribe ?? noSubscription,
    lock?.getSnapshot ?? noSnapshot,
    lock?.getSnapshot ?? noSnapshot,
  );
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    function reset() {
      request.current = null;
      setPending(false);
      setFailed(false);
    }
    reset();
    const unsubscribe = lock?.subscribe(() => {
      if (lock.getSnapshot().phase !== "open") reset();
    });
    return () => {
      request.current = null;
      unsubscribe?.();
    };
  }, [lock]);
  if (!lock || (policy !== "allow" && policy !== "deny")) return null;

  const ko = lang === "ko";
  const open = snapshot?.phase === "open" && lock.canRender();
  const registrationPolicy = policy === "deny"
    ? (ko ? "조직 정책에서 등록을 금지합니다." : "Organization policy prohibits registration.")
    : (ko ? "조직 정책에서 등록을 허용합니다." : "Organization policy allows registration.");

  async function openPanel(operation: "register" | "display") {
    if (!lock || request.current) return;
    const start = lock.getSnapshot();
    if (start.phase !== "open") return;
    if (!lock.canRender()) {
      lock.hide();
      return;
    }

    const token = Symbol();
    request.current = token;
    setPending(true);
    setFailed(false);
    try {
      const opened = await requestOtpPanel({ operation, policy, lock, lang, invoke });
      if (request.current !== token) return;
      if (!lock.canRender()) lock.hide();
      else if (!opened) setFailed(true);
    } finally {
      if (request.current === token) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return (
    <div className="row otp-panel" data-testid="otp-policy-status">
      <div className="row-text">
        <div className="row-title">{ko ? "로컬 OTP 정책" : "Local OTP policy"}</div>
        <div className="row-desc">
          <div>{registrationPolicy}</div>
          <div>{ko
            ? "이 Mac 사용자와 동일한 앱에서 OTP를 공유합니다. 다른 조직으로 전환해도 같은 별칭을 입력하면 같은 프로필을 조회할 수 있습니다."
            : "OTP profiles are local to this Mac user and app. After switching organizations in the same app, entering the same alias can access the same profile."}</div>
        </div>
        <div className="otp-panel__actions">
          {open && (
            <>
              {policy === "allow" && (
                <button type="button" data-testid="otp-panel-register" disabled={pending}
                  onClick={() => void openPanel("register")}>
                  {ko ? "등록" : "Register"}
                </button>
              )}
              <button type="button" data-testid="otp-panel-display" disabled={pending}
                onClick={() => void openPanel("display")}>
                {ko ? "코드 표시" : "Show code"}
              </button>
            </>
          )}
          {(!open || failed) && (
            <button type="button" data-testid="otp-panel-lock"
              disabled={snapshot?.phase !== "open"}
              onClick={(event) => { if (event.nativeEvent.isTrusted) lock.hide(); }}>
              {ko ? "다시 인증" : "Verify again"}
            </button>
          )}
        </div>
        <div className="otp-panel__status" role="status">
          {open && failed && (ko
            ? "OTP 창을 열 수 없습니다. 다시 인증한 후 시도하세요."
            : "Could not open the OTP panel. Verify again and retry.")}
        </div>
      </div>
    </div>
  );
}
