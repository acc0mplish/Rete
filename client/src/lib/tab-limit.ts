import type { Problem } from "./api";
import { getLang } from "./i18n";
import type { Session } from "./store";

export const MAX_SESSION_TABS = 8;

const tabLimitProblems = new WeakSet<object>();

export function tabCapacityText(count: number, hidden: number, lang: "ko" | "en"): string {
  const capacity = `${count}/${MAX_SESSION_TABS}`;
  const atLimit = count >= MAX_SESSION_TABS;
  if (lang === "ko") {
    const summary = `연결 탭 ${capacity}개 (숨긴 탭 ${hidden}개)`;
    return atLimit ? `${summary}. 새 연결을 추가하려면 필요 없는 탭을 닫으세요. 탭을 숨겨도 자리가 나지 않습니다.` : summary;
  }
  const summary = `Connection tabs: ${capacity} (${hidden} hidden)`;
  return atLimit ? `${summary}. To add a new connection, close a tab you no longer need. Hiding a tab does not free up space.` : summary;
}

export function isTabLimitProblem(error: unknown): boolean {
  return typeof error === "object" && error !== null && tabLimitProblems.has(error);
}

export function tabLimitReached(sessions: readonly Session[], replacing: boolean): boolean {
  // Parked and disconnected tabs are still in the session list.
  return sessions.length >= MAX_SESSION_TABS && !replacing;
}

export function tabLimitProblem(): Problem {
  const detail = getLang() === "ko"
    ? `숨긴 탭을 포함해 연결 탭은 최대 ${MAX_SESSION_TABS}개까지 보유할 수 있습니다. 필요 없는 탭을 닫고 다시 시도하세요.`
    : `You can keep up to ${MAX_SESSION_TABS} connection tabs, including hidden tabs. Close a tab you no longer need and try again.`;
  const problem: Problem = { kind: "failed", detail };
  tabLimitProblems.add(problem);
  return problem;
}
