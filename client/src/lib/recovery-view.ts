import { RECOVERY_LIMIT_MS, type RecoveryState } from "./recovery-window.ts";

export type RecoveryLanguage = "en" | "ko";

const copy = {
  en: {
    title: "Session view recovery",
    waiting: "Connection interrupted.",
    restoring: "Restoring the approved session view.",
    action: "Restore view",
    approval: "Approve the session again to continue.",
    disabled: "Session view recovery is disabled.",
    expired: "The recovery window expired.",
    hidden: "The viewer was hidden.",
    target: "The target device changed.",
    session: "The session changed.",
    unavailable: "The session view could not be restored.",
    elapsed: (seconds: number, limit: number) => `${seconds}s elapsed · ${limit}s limit`,
  },
  ko: {
    title: "세션 보기 복구",
    waiting: "연결이 끊겼습니다.",
    restoring: "승인된 세션 보기를 복구 중입니다.",
    action: "보기 복구",
    approval: "계속하려면 세션을 다시 승인하세요.",
    disabled: "세션 보기 복구가 꺼져 있습니다.",
    expired: "복구 가능 시간이 지났습니다.",
    hidden: "보기 화면이 숨겨졌습니다.",
    target: "대상 장치가 바뀌었습니다.",
    session: "세션이 바뀌었습니다.",
    unavailable: "세션 보기를 복구하지 못했습니다.",
    elapsed: (seconds: number, limit: number) => `${seconds}초 경과 · 최대 ${limit}초`,
  },
};

export function recoveryView(state: RecoveryState, lang: RecoveryLanguage) {
  const text = copy[lang];
  if (state.phase === "connected") return null;
  if (state.phase === "blocked") {
    return {
      title: text.title,
      message: text[state.reason],
      detail: state.reason === "disabled" || state.reason === "approval" ? null : text.approval,
      elapsed: null,
      blurred: false,
      action: null,
    };
  }
  return {
    title: text.title,
    message: text[state.phase],
    detail: null,
    elapsed: text.elapsed(Math.floor(state.elapsedMs / 1000), RECOVERY_LIMIT_MS / 1000),
    blurred: true,
    action: state.phase === "waiting" ? text.action : null,
  };
}
