import { useId, useState, useSyncExternalStore } from "react";
import { useLang, type Lang } from "../lib/i18n";
import { store, type Session } from "../lib/store";
import {
  historyExpiryDelay, historyMatches, observeSessionHistory,
  type HistoryEntry, type HistoryPhase, type HistoryStatus, type HistoryType,
} from "../lib/session-history";
import { createHistoryStorage, HISTORY_KEY } from "../lib/session-history-storage";
import "./localHistory.css";

type Copy = Record<HistoryType | HistoryStatus |
  "title" | "enable" | "hint" | "search" | "remove" | "clear" | "reset" |
  "empty" | "noMatches" | "error" | "seconds", string>;

const copy = {
  en: {
    title: "Local session history", enable: "Record sessions on this device",
    hint: "Keeps up to 100 entries for 30 days. Turning recording off clears history.",
    search: "Search date, session type, or status", remove: "Delete", clear: "Delete all",
    reset: "Turn off and clear history", empty: "No recorded sessions.", noMatches: "No matching sessions.",
    error: "Could not access or update local history.", seconds: "sec",
    desktop: "Remote desktop", viewOnly: "View only", application: "Remote app",
    extension: "Extended display", terminal: "Terminal", ended: "Ended", interrupted: "Interrupted",
  },
  ko: {
    title: "로컬 세션 이력", enable: "이 기기에 세션 기록",
    hint: "최대 100건을 30일간 보관합니다. 기록을 끄면 이력이 삭제됩니다.",
    search: "날짜, 세션 유형 또는 상태 검색", remove: "삭제", clear: "전체 삭제",
    reset: "기록 끄기 및 이력 삭제", empty: "기록된 세션이 없습니다.", noMatches: "검색 결과가 없습니다.",
    error: "로컬 이력에 접근하거나 변경할 수 없습니다.", seconds: "초",
    desktop: "원격 데스크톱", viewOnly: "보기 전용", application: "원격 앱",
    extension: "확장 화면", terminal: "터미널", ended: "종료", interrupted: "중단",
  },
} satisfies Record<Lang, Copy>;

function inspect(session: Session): { type: HistoryType; phase: HistoryPhase } {
  if (session.kind === "terminal") {
    if (session.termState === "exited") return { type: "terminal", phase: "ended" };
    if (session.termState === "failed") return { type: "terminal", phase: "interrupted" };
  }
  const type = session.kind === "desktop" ? session.initialMode : "terminal";
  if (session.state === "closed") {
    const reason = session.closedReason?.kind;
    return { type, phase: reason && reason !== "sessionEnded" ? "interrupted" : "ended" };
  }
  const active = session.state === "live" && (session.kind === "desktop" || session.termState === "open");
  return { type, phase: active ? "active" : "pending" };
}

const storage = createHistoryStorage(() => window.localStorage);
const listeners = new Set<() => void>();
let snapshot = { enabled: false, entries: [] as HistoryEntry[], error: false };
let expiryTimer: number | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const setRecording = observeSessionHistory(
  { get: () => store.get().sessions, subscribe: store.subscribe },
  inspect,
  (session, update) => session.subscribe(update),
  (entry) => refresh(() => storage.append(entry)),
);

function refresh(change?: () => void) {
  clearTimeout(expiryTimer);
  snapshot = storage.refresh(snapshot, change);
  setRecording(snapshot.enabled);
  const delay = historyExpiryDelay(snapshot.entries, Date.now());
  if (delay !== undefined) expiryTimer = window.setTimeout(() => refresh(), delay);
  for (const listener of listeners) listener();
}

window.addEventListener("storage", (event) => {
  if (event.key === HISTORY_KEY || event.key === null) refresh();
});
window.addEventListener("focus", () => refresh());
refresh();

export default function LocalHistory() {
  const lang = useLang();
  const t = copy[lang];
  const titleId = useId();
  const hintId = useId();
  const [query, setQuery] = useState("");
  const { enabled, entries, error } = useSyncExternalStore(subscribe, () => snapshot);
  const dates = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" });
  const rows = entries.map((entry, index) => {
    const time = dates.format(entry.timestamp);
    return { entry, index, time };
  }).filter(({ entry, time }) => historyMatches([time, t[entry.type], t[entry.status]], query));

  return (
    <section className="local-history" aria-labelledby={titleId}>
      <h2 id={titleId} className="card-title">{t.title}</h2>
      <label className="local-history-consent">
        <input type="checkbox" checked={enabled} aria-describedby={hintId}
          onChange={(event) => refresh(() => storage.setEnabled(event.currentTarget.checked))} />
        {t.enable}
      </label>
      <p id={hintId}>{t.hint}</p>
      {error && (
        <>
          <p role="alert">{t.error}</p>
          <button type="button" className="ghost-btn small" onClick={() => refresh(() => storage.setEnabled(false))}>
            {t.reset}
          </button>
        </>
      )}
      {enabled && (
        <>
          <label className="local-history-search">
            {t.search}
            <input type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
          </label>
          <button type="button" className="ghost-btn small" disabled={!entries.length}
            onClick={() => refresh(() => storage.clear())}>{t.clear}</button>
          {!rows.length && <p role="status">{entries.length ? t.noMatches : t.empty}</p>}
          <ul aria-label={t.title}>
            {rows.map(({ entry, index, time }) => (
              <li key={index}>
                <time dateTime={new Date(entry.timestamp).toISOString()}>{time}</time>
                <span>{t[entry.type]} · {entry.durationSeconds} {t.seconds} · {t[entry.status]}</span>
                <button type="button" className="ghost-btn small"
                  aria-label={`${t.remove} · ${time} · ${t[entry.type]} · ${t[entry.status]}`}
                  onClick={() => refresh(() => storage.remove(entry))}>{t.remove}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
