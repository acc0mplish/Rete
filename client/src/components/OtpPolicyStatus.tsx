import { useContext } from "react";
import type { Lang } from "../lib/i18n";
import { otpAccess } from "../lib/otpAccess";
import { OtpLockContext } from "./otpLockContext";

export default function OtpPolicyStatus({ lang, policy }: { lang: Lang; policy: "allow" | "deny" }) {
  const lock = useContext(OtpLockContext);
  const registration = otpAccess("register", policy, lock, false);
  const display = otpAccess("display", policy, lock, false);
  if ((registration !== "denied" && registration !== "unavailable") || display !== "unavailable") return null;

  const ko = lang === "ko";
  const registrationPolicy = registration === "denied"
    ? (ko ? "조직 정책에서 등록을 금지합니다." : "Organization policy prohibits registration.")
    : (ko ? "조직 정책에서 등록을 허용합니다." : "Organization policy allows registration.");

  return (
    <div className="row" data-testid="otp-policy-status">
      <div className="row-text">
        <div className="row-title">{ko ? "로컬 OTP 정책" : "Local OTP policy"}</div>
        <div className="row-desc">
          <div>{registrationPolicy}</div>
          <div>{ko
            ? "키체인 연동 전에는 등록과 코드 표시를 사용할 수 없습니다."
            : "Registration and code display are unavailable until Keychain integration is in place."}</div>
        </div>
      </div>
    </div>
  );
}
