import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { captureHistoryDevice } from "../lib/history-device";
import { useLang, type Lang } from "../lib/i18n";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { store, type Session } from "../lib/store";
import { localToolAvailable, useLocalToolEnabled } from "../modules/local-tools";
import {
  historyMatches, observeSessionHistory,
  type HistoryPhase, type HistoryStatus, type HistoryType,
} from "../lib/session-history";
import { createBrowserHistory, refreshHistoryOnStorage } from "../lib/session-history-storage";
import { canUseHistoryDevices, HistoryDevice, historyDeviceName, useHistoryDevices } from "./HistoryDevice";
import "./localHistory.css";
import "./reteHistory.css";

const reteRedesign = (import.meta as ImportMeta & { readonly env?: Record<string, unknown> }).env?.VITE_RETE_REDESIGN === "1";

type HistoryFilter = "all" | "desktop" | "terminal";

function matchesFilter(type: HistoryType, filter: HistoryFilter): boolean {
  if (filter === "all") return true;
  return filter === "terminal" ? type === "terminal" : type !== "terminal";
}

type Copy = Record<HistoryType | HistoryStatus |
  "title" | "enable" | "hint" | "search" | "remove" | "clear" | "reset" |
  "empty" | "noMatches" | "error" | "deleteConflict" | "seconds" | "filter" | "all" | "count", string>;

const copy = {
  en: {
    title: "Local session history", enable: "Record sessions on this device",
    hint: "Keeps up to 100 entries for 30 days. Turning recording off clears history.",
    search: "Search date, session type, status, or saved device name", remove: "Delete", clear: "Delete all",
    reset: "Turn off and clear history", empty: "No recorded sessions.", noMatches: "No matching sessions.",
    error: "Could not access or update local history.", seconds: "sec",
    deleteConflict: "Another window changed the history. Review the updated list and retry the deletion if needed.",
    desktop: "Remote desktop", viewOnly: "View only", application: "Remote app",
    extension: "Extended display", terminal: "Terminal", ended: "Ended", interrupted: "Interrupted",
    filter: "Filter by session type", all: "All", count: "{shown} of {total} sessions",
  },
  ko: {
    title: "로컬 세션 이력", enable: "이 기기에 세션 기록",
    hint: "최대 100건을 30일간 보관합니다. 기록을 끄면 이력이 삭제됩니다.",
    search: "날짜, 세션 유형, 상태 또는 저장된 기기 이름 검색", remove: "삭제", clear: "전체 삭제",
    reset: "기록 끄기 및 이력 삭제", empty: "기록된 세션이 없습니다.", noMatches: "검색 결과가 없습니다.",
    error: "로컬 이력에 접근하거나 변경할 수 없습니다.", seconds: "초",
    deleteConflict: "다른 창에서 이력을 변경해 삭제 요청을 적용하지 못했습니다. 목록을 확인하고 필요하면 다시 삭제하세요.",
    desktop: "원격 데스크톱", viewOnly: "보기 전용", application: "원격 앱",
    extension: "확장 화면", terminal: "터미널", ended: "종료", interrupted: "중단",
    filter: "세션 유형 필터", all: "전체", count: "전체 {total}건 중 {shown}건",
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

const setRecording = observeSessionHistory(
  { get: () => store.get().sessions, subscribe: store.subscribe },
  inspect,
  (session, update) => session.subscribe(update),
  (entry, generation, binding): void => {
    if (binding) {
      void binding.then((device) => history.append(device ? { ...entry, device } : entry, generation));
    } else void history.append(entry, generation);
  },
  undefined,
  (): string | null => history.captureGeneration(),
  (session) => {
    if (session.kind !== "desktop" || session.sid === null) return;
    return captureHistoryDevice(session, () => {
      const current = store.get();
      return canUseHistoryDevices(current, session.server) ? current.devices : undefined;
    });
  },
);

const history = createBrowserHistory(
  () => window.localStorage,
  () => localToolAvailable("ui.history") && localToolPreferences().historyAccessAllowed(),
  setRecording,
  (refresh, delay) => {
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  },
);
const { refresh } = history;

if (typeof window !== "undefined" && localToolAvailable("ui.history")) {
  // Keep the preference subscription for the window lifetime, including off home.
  localToolPreferences().subscribe(() => refresh());
  window.addEventListener("storage", (event) => {
    refreshHistoryOnStorage(event, setRecording, refresh);
  });
  window.addEventListener("focus", () => refresh());
  refresh();
}

export default function LocalHistory() {
  return useLocalToolEnabled("ui.history") ? <HistoryPanel /> : null;
}

function HistoryPanel() {
  const lang = useLang();
  const t = copy[lang];
  const titleId = useId();
  const hintId = useId();
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<HistoryFilter>("all");
  const { enabled, entries, error, deleteConflict } = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const [pending, setPending] = useState<boolean | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { state, matches } = useHistoryDevices(entries, enabled && !error && pending === null);
  useEffect(() => {
    if (!enabled) {
      setQuery("");
      setTypeFilter("all");
    }
  }, [enabled]);
  function changeConsent(checked: boolean) {
    setPending(checked);
    void history.setEnabled(checked).finally(() => setPending(null));
  }
  function deleteEntries(change: () => Promise<void>) {
    setDeleting(true);
    void change().finally(() => setDeleting(false));
  }
  const filters: HistoryFilter[] = ["all"];
  if (entries.some((entry) => matchesFilter(entry.type, "desktop"))) filters.push("desktop");
  if (entries.some((entry) => matchesFilter(entry.type, "terminal"))) filters.push("terminal");
  const filter = filters.includes(typeFilter) ? typeFilter : "all";
  const dates = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" });
  const rows = entries.map((entry, index) => {
    const time = dates.format(entry.timestamp);
    const device = matches.get(entry);
    return { entry, index, time, device, name: device ? historyDeviceName(device) : "" };
  }).filter(({ entry }) => matchesFilter(entry.type, filter))
    .filter(({ entry, time, name }) => historyMatches([time, t[entry.type], t[entry.status], name], query));
  const firstDeviceRow = new Map(rows.toReversed().flatMap(({ device, entry }) => device ? [[device, entry] as const] : []));
  const countText = t.count.replace("{shown}", String(rows.length)).replace("{total}", String(entries.length));

  return (
    <section className={reteRedesign ? "local-history rete-history" : "local-history"} aria-labelledby={titleId}>
      <h2 id={titleId} className="card-title">{t.title}</h2>
      <label className="local-history-consent">
        <input type="checkbox" checked={pending ?? enabled} disabled={pending !== null || deleting} aria-describedby={hintId}
          onChange={(event) => changeConsent(event.currentTarget.checked)} />
        {t.enable}
      </label>
      <p id={hintId}>{t.hint}</p>
      {deleteConflict && !error && <p role="status">{t.deleteConflict}</p>}
      {error && (
        <>
          <p role="alert">{t.error}</p>
          <button type="button" className="ghost-btn small" disabled={pending !== null} onClick={() => changeConsent(false)}>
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
          {reteRedesign && (
            <div className="rete-history-controls">
              <div className="rete-history-filters" role="group" aria-label={t.filter}>
                {filters.map((value) => (
                  <button key={value} type="button" className="rete-history-filter" aria-pressed={filter === value}
                    onClick={() => setTypeFilter(value)}>{value === "all" ? t.all : t[value]}</button>
                ))}
              </div>
              <span className="rete-history-count" role="status" aria-live="polite">{countText}</span>
            </div>
          )}
          <button type="button" className="ghost-btn small" disabled={!entries.length || pending !== null || deleting}
            onClick={() => deleteEntries(() => history.clear(entries))}>{t.clear}</button>
          {!rows.length && <p role="status">{entries.length ? t.noMatches : t.empty}</p>}
          <ul aria-label={t.title}>
            {rows.map(({ entry, index, time, device, name }) => (
              <li key={entry.device?.salt ?? index}>
                <time dateTime={new Date(entry.timestamp).toISOString()}>{time}</time>
                <span>{t[entry.type]} · {entry.durationSeconds} {t.seconds} · {t[entry.status]}</span>
                {name && <span>{name}</span>}
                <div className="local-history-actions">
                  {device && firstDeviceRow.get(device) === entry && !deleting && (
                    <HistoryDevice device={device} state={state} authorize={(act) => history.useEntry(entry, act)} />
                  )}
                  <button type="button" className="ghost-btn small"
                    aria-label={`${t.remove} · ${time} · ${t[entry.type]} · ${t[entry.status]}`}
                    disabled={pending !== null || deleting} onClick={() => deleteEntries(() => history.remove(entry))}>{t.remove}</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
