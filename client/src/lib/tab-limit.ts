import type { Problem } from "./api";
import { getLang } from "./i18n";
import type { Session } from "./store";

const MAX_SESSION_TABS = 8;

export function tabLimitReached(sessions: readonly Session[], replacing: boolean): boolean {
  // Parked and disconnected tabs are still in the session list.
  return sessions.length >= MAX_SESSION_TABS && !replacing;
}

export function tabLimitProblem(): Problem {
  const detail = getLang() === "ko"
    ? `숨긴 탭을 포함해 연결 탭은 최대 ${MAX_SESSION_TABS}개까지 보유할 수 있습니다. 필요 없는 탭을 닫고 다시 시도하세요.`
    : `You can keep up to ${MAX_SESSION_TABS} connection tabs, including hidden tabs. Close a tab you no longer need and try again.`;
  return { kind: "failed", detail };
}
