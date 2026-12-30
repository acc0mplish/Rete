import { getLang, t } from "./i18n.ts";
import type { RemoteSession } from "./session";

const restoreCopy = {
  activeSession: {
    en: "Another session is active. The current layout was kept.",
    ko: "다른 세션이 활성 상태여서 현재 화면 배치를 유지했습니다.",
  },
  staleOwnership: {
    en: "Display ownership changed. The current layout was kept.",
    ko: "화면 소유권이 변경되어 현재 화면 배치를 유지했습니다.",
  },
  layoutChanged: {
    en: "The current display layout could not be verified. The current layout was kept.",
    ko: "현재 화면 배치를 확인할 수 없어 그대로 유지했습니다.",
  },
  displayLost: {
    en: "The virtual display was lost during privacy mode.",
    ko: "프라이버시 모드 중 가상 디스플레이 연결이 끊어졌습니다.",
  },
  driverMissing: {
    en: "The virtual display driver is unavailable.",
    ko: "가상 디스플레이 드라이버를 사용할 수 없어 가상 화면을 제공할 수 없습니다.",
  },
  pending: {
    en: "Local display recovery is still pending.",
    ko: "로컬 디스플레이 복구가 아직 완료되지 않았습니다.",
  },
} as const;

const unavailableWithoutDriverAdvice = {
  en: "The selected privacy method is unavailable.",
  ko: "선택한 프라이버시 방식을 사용할 수 없습니다.",
} as const;

export type VirtualRestoreReason = keyof typeof restoreCopy;

type VirtualRestoreSession = Pick<RemoteSession, "sid" | "state" | "mode" | "hostPlatform" | "privacyState" | "privacyDetail">;

export function currentVirtualRestoreReason(session: VirtualRestoreSession): VirtualRestoreReason | undefined {
  if (session.sid == null || session.state !== "live" || session.mode !== "desktop"
    || session.hostPlatform !== "windows"
    || (session.privacyState !== "failed" && session.privacyState !== "unavailable")) return undefined;
  return reportedRestoreReason(session.privacyDetail);
}

function reportedRestoreReason(detail: VirtualRestoreSession["privacyDetail"]) {
  switch (detail) {
    case "local display recovery still pending": return "pending";
    case "virtual display lost during privacy mode": return "displayLost";
    case "virtual display driver unavailable during privacy mode": return "driverMissing";
    default: return undefined;
  }
}

export function virtualRestoreMessage(reason: VirtualRestoreReason, lang: "en" | "ko") {
  return restoreCopy[reason][lang];
}

type PrivacyHintSession = VirtualRestoreSession & Pick<RemoteSession, "inputProtectionWarning" | "privacyWarning">;

export function privacyHint(s: PrivacyHintSession): string {
  if (s.inputProtectionWarning) return t("privacy.inputProtectionRequired");
  const reason = currentVirtualRestoreReason(s);
  const recoveryDetail = reason ? virtualRestoreMessage(reason, getLang()) : undefined;

  const mac = s.hostPlatform === "mac";
  switch (s.privacyState) {
    case "unavailable": {
      const explanation = reason === "displayLost"
        ? unavailableWithoutDriverAdvice[getLang()]
        : t(mac ? "privacy.unavailableMac" : "privacy.unavailable");
      if (!recoveryDetail) return explanation;
      return `${explanation}${explanation.endsWith(".") ? "" : "."} ${recoveryDetail}`;
    }
    case "notAllowed":
      return t("privacy.notAllowed");
    case "starting":
      return t(mac ? "privacy.startingMac" : "privacy.starting");
    case "on":
      return t("privacy.on");
    case "screenOnly":
      return t("privacy.screenOnly");
    case "failed": {
      const ordinaryDetail = s.sid != null && s.state === "live" && !reportedRestoreReason(s.privacyDetail)
        ? s.privacyDetail
        : undefined;
      return t("privacy.failed", { detail: recoveryDetail ?? ordinaryDetail ?? "—" });
    }
    default:
      if (s.privacyWarning) return t("privacy.notStarted");
      return t(mac ? "privacy.offMac" : "privacy.off");
  }
}
