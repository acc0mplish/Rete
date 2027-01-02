import type { AttentionReason, ClientFilters, ClientPage, DeviceRow } from "../contracts.ts";
import { ATTENTION_REASON_LABELS, ATTENTION_REASONS } from "../contracts.ts";
import { IconApple, IconLinux, IconMonitor, IconWindows } from "../../Icons.tsx";
import "./fleetTable.css";
const KNOWN_ATTENTION_REASONS: ReadonlySet<string> = new Set(ATTENTION_REASONS);
function attentionReasonsOf(row: DeviceRow): readonly AttentionReason[] {
  const raw = row.attentionReasons;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<AttentionReason>();
  const reasons: AttentionReason[] = [];
  for (const reason of raw) {
    if (typeof reason !== "string" || !KNOWN_ATTENTION_REASONS.has(reason)) continue;
    const known = reason as AttentionReason;
    if (seen.has(known)) continue;
    seen.add(known);
    reasons.push(known);
  }
  return reasons;
}
const HANGUL = /[\u3131-\u318e\uac00-\ud7a3]/;
const ATTENTION_EN_FALLBACK: Readonly<Record<string, string>> = {
  "never-reported": "Never reported",
  "long-unreported": "Long unreported",
  "not-reported": "Not reported",
  unreported: "Not reported",
  "no-report": "No report",
  "missing-report": "Missing report",
};
function attentionLabel(reason: AttentionReason, ko: boolean): string {
  const labels = ATTENTION_REASON_LABELS[reason];
  const label = labels ? labels[ko ? "ko" : "en"] : undefined;
  if (ko) return label || "알 수 없음";
  if (!label || HANGUL.test(label)) {
    return ATTENTION_EN_FALLBACK[reason] ?? "Not reported";
  }
  return label;
}
function AttentionLabels({ row, ko }: { row: DeviceRow; ko: boolean }) {
  const reasons = attentionReasonsOf(row);
  if (reasons.length === 0) return null;
  const title = reasons.map(reason => attentionLabel(reason, ko)).join(" · ");
  return (
    <span className="rc-attention" data-testid="attention-reasons" title={title}>
      {reasons.map(reason => (
        <span key={reason} className="rc-attention__label" data-reason={reason}>
          {attentionLabel(reason, ko)}
        </span>
      ))}
    </span>
  );
}
type SortBy = ClientFilters["sort"]["by"];
type Tone = "ok" | "warn" | "bad" | "idle" | "suspended";
const STATUS: Record<DeviceRow["reportState"], { en: string; ko: string; tone: Tone }> = {
  normal: { en: "Reporting", ko: "정상 보고", tone: "ok" },
  delayed: { en: "Delayed", ko: "보고 지연", tone: "warn" },
  "long-unreported": { en: "Long unreported", ko: "장기 미보고", tone: "bad" },
  "never-reported": { en: "Never reported", ko: "보고 이력 없음", tone: "idle" },
  pending: { en: "Pending", ko: "보고 대기", tone: "idle" },
};
const UNKNOWN_STATUS: { en: string; ko: string; tone: Tone } = { en: "Unknown", ko: "상태 알 수 없음", tone: "idle" };
type KnownOs = "macos" | "windows" | "linux";
function normalizeOs(os: DeviceRow["os"] | null): KnownOs | null {
  if (typeof os !== "string") return null;
  const value = os.trim().toLowerCase();
  if (value === "macos" || value === "mac" || value === "osx" || value === "darwin") return "macos";
  if (value === "windows" || value === "win" || value === "win32") return "windows";
  if (value === "linux") return "linux";
  if (value.includes("darwin") || value.includes("mac os") || value.includes("macos")) return "macos";
  if (value.includes("windows") || value.startsWith("win")) return "windows";
  if (value.includes("linux")) return "linux";
  return null;
}
function osName(os: DeviceRow["os"], ko: boolean) {
  switch (normalizeOs(os)) {
    case "macos": return "macOS";
    case "windows": return "Windows";
    case "linux": return "Linux";
    default: return ko ? "알 수 없음" : "Unknown";
  }
}
function OsIcon({ os, size }: { os: DeviceRow["os"] | null; size: number }) {
  switch (normalizeOs(os)) {
    case "macos": return <IconApple size={size} />;
    case "windows": return <IconWindows size={size} />;
    case "linux": return <IconLinux size={size} />;
    default: return <IconMonitor size={size} />;
  }
}
function formatDate(date: Date, ko: boolean, withTime: boolean) {
  return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", withTime ? { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } : { year: "numeric", month: "short", day: "numeric" }).format(date);
}
function relTime(iso: string | null, asOf: string, ko: boolean) {
  if (!iso) return ko ? "보고 없음" : "No report";
  const d = new Date(iso), ref = new Date(asOf);
  if (Number.isNaN(d.getTime()) || Number.isNaN(ref.getTime())) return "—";
  const sec = Math.max(0, Math.floor((ref.getTime() - d.getTime()) / 1000));
  if (sec < 60) return ko ? "방금 전" : "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return ko ? `${min}분 전` : `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return ko ? `${hr}시간 전` : `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return day < 30 ? (ko ? `${day}일 전` : `${day}d ago`) : formatDate(d, ko, false);
}
function absTime(iso: string | null, ko: boolean) {
  if (!iso) return ko ? "보고 기록 없음" : "No report recorded";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : formatDate(d, ko, true);
}
function statusOf(row: DeviceRow, page: ClientPage, ko: boolean): { text: string; tone: Tone; title?: string } {
  if (row.reportSuspended) return { text: ko ? "보고 중지" : "Suspended", tone: "suspended", title: ko ? "기기 보고가 중지되어 있습니다." : "Reporting is suspended for this device." };
  const s = STATUS[row.reportState] ?? UNKNOWN_STATUS;
  if (row.reportState === "normal") {
    if (page.collection?.some((o) => o.site.id === row.site.id)) {
      return { text: ko ? "동결됨" : "Frozen", tone: "warn", title: ko ? "사이트 수집이 동결되어 최신 상태가 아닐 수 있습니다." : "Site collection is frozen, so this status may be stale." };
    }
    if (row.versionTarget?.state === "below") {
      return { text: ko ? "버전 미달" : "Version below target", tone: "warn", title: ko ? "설치된 버전이 목표 버전보다 낮습니다." : "Installed version is below the target version." };
    }
  }
  return { text: ko ? s.ko : s.en, tone: s.tone };
}
const UNREPORTED_VERSION = "미보고";
function versionLabel(version: DeviceRow["version"], lastReportAt: string | null | undefined, ko: boolean): DeviceRow["version"] {
  if (ko || lastReportAt !== null || version !== UNREPORTED_VERSION) return version;
  return "Not reported";
}
const subtitleOf = (row: DeviceRow, ko: boolean, showOs: boolean) => {
  const parts: string[] = [];
  if (showOs) parts.push(osName(row.os, ko));
  if (row.alias) parts.push(row.alias);
  return parts.join(" · ");
};
const groupOf = (row: DeviceRow, ko: boolean) => row.group?.label ?? (ko ? "미지정" : "Unassigned");
export interface FleetTableProps {
  ko: boolean;
  page: ClientPage;
  filters: ClientFilters;
  onFilters: (f: ClientFilters) => void;
  view: "list" | "grid";
  hiddenColumns: string[];
  selectedId: string | null;
  onSelect: (r: DeviceRow) => void;
  checked: string[];
  onChecked: (ids: string[]) => void;
}
export function FleetTable({ ko, page, filters, onFilters, view, hiddenColumns, selectedId, onSelect, checked, onChecked }: FleetTableProps) {
  const showGroup = !hiddenColumns.includes("group"), showTime = !hiddenColumns.includes("time");
  const showVersion = !hiddenColumns.includes("version"), showStatus = !hiddenColumns.includes("status");
  const showOs = !hiddenColumns.includes("os"), showName = !hiddenColumns.includes("name");
  const ids = page.items.map((r) => r.id);
  const allOn = ids.length > 0 && ids.every((id) => checked.includes(id));
  const someOn = ids.some((id) => checked.includes(id));
  const toggleOne = (id: string) => onChecked(checked.includes(id) ? checked.filter((v) => v !== id) : [...checked, id]);
  const toggleAll = () => { const set = new Set(checked); ids.forEach((id) => (allOn ? set.delete(id) : set.add(id))); onChecked([...set]); };
  const onSort = (by: SortBy) => onFilters({ ...filters, sort: { by, direction: filters.sort.by === by && filters.sort.direction === "asc" ? "desc" : "asc" } });
  const ariaSort = (by: SortBy): "ascending" | "descending" | "none" => (filters.sort.by === by ? (filters.sort.direction === "asc" ? "ascending" : "descending") : "none");
  const pick = (target: EventTarget | null, row: DeviceRow) => { if (target instanceof Element && target.closest("button,input,a,select,label,textarea")) return; onSelect(row); };
  const sortButton = (by: SortBy, label: string, surface: "bar" | "header") => {
    const active = filters.sort.by === by;
    const dir = active ? (ko ? (filters.sort.direction === "asc" ? "오름차순" : "내림차순") : filters.sort.direction === "asc" ? "ascending" : "descending") : "";
    return <button type="button" className="rc-sort" data-active={active} data-sort={by} data-sort-surface={surface} aria-label={ko ? `${label} 정렬${dir ? `, ${dir}` : ""}` : `Sort by ${label}${dir ? `, ${dir}` : ""}`} onClick={() => onSort(by)}>{label}{active ? <span className="rc-arrow" aria-hidden="true">{filters.sort.direction === "asc" ? "↑" : "↓"}</span> : <span className="rc-arrow rc-arrow--idle" aria-hidden="true">↕</span>}</button>;
  };
  const labels = { name: ko ? "이름" : "Name", os: "OS", group: ko ? "그룹" : "Group", time: ko ? "최근 보고" : "Last report", version: ko ? "버전" : "Version", status: ko ? "상태" : "Status" };
  const fallbackName = ko ? "기기" : "Device";
  const displayNameOf = (row: DeviceRow) => (showName && typeof row.name === "string" && row.name.trim() !== "" ? row.name : fallbackName);
  const accessibleNameOf = (row: DeviceRow) => (typeof row.name === "string" && row.name.trim() !== "" ? row.name : fallbackName);
  const empty = <div className="rc-empty" role="status">{ko ? "조건에 맞는 기기가 없습니다." : "No devices match the current filters."}</div>;
  return (
    <div className={`rc-device-results rc-device-results--${view}`} role="region" aria-label={ko ? "기기 목록" : "Device list"}>
      <div className="rc-sortbar" role="group" aria-label={ko ? "정렬" : "Sort"}>
        <span className="rc-sortlabel">{ko ? "정렬" : "Sort"}</span>
        {sortButton("name", labels.name, "bar")}
        {sortButton("os", labels.os, "bar")}
        {sortButton("group", labels.group, "bar")}
        {sortButton("lastReportAt", labels.time, "bar")}
        {sortButton("version", labels.version, "bar")}
        {sortButton("status", labels.status, "bar")}
      </div>
      {view === "grid" ? (
        page.items.length === 0 ? empty : (
          <div className="rc-device-results-grid" role="list" aria-label={ko ? "기기 타일" : "Device tiles"}>
            {page.items.map((row) => {
              const selected = selectedId === row.id, st = statusOf(row, page, ko), sub = subtitleOf(row, ko, showOs), group = groupOf(row, ko);
              const version = versionLabel(row.version, row.lastReportAt, ko);
              const name = displayNameOf(row), fullName = accessibleNameOf(row);
              const label = ko ? `${fullName} 기기 보기` : `View device ${fullName}`;
              return (
                <div key={row.id} className="rc-tile" role="listitem" data-selected={selected} onClick={(e) => pick(e.target, row)}>
                  <div className="rc-tile-head">
                    <input type="checkbox" className="rc-cb" checked={checked.includes(row.id)} onChange={() => toggleOne(row.id)} aria-label={ko ? `${fullName} 선택` : `Select ${fullName}`} />
                    <button type="button" className="rc-tile-open" data-device-id={row.id} aria-pressed={selected} aria-label={label} onClick={() => onSelect(row)}>
                      <span className="rc-os" aria-hidden="true" data-fallback={showOs ? undefined : "os"}><OsIcon os={showOs ? row.os : null} size={20} /></span>
                      <span className="rc-tile-text"><strong className="rc-name" data-fallback={showName ? undefined : "name"} title={name}>{name}</strong>{sub !== "" && <span className="rc-sub" title={sub}>{sub}</span>}<AttentionLabels row={row} ko={ko} /></span>
                    </button>
                  </div>
                  <div className="rc-tile-meta">
                    {showGroup && <div title={group}><span>{labels.group}</span><span className="rc-trunc" title={group}>{group}</span></div>}
                    {showTime && <div><span>{labels.time}</span><span className="rc-time" title={absTime(row.lastReportAt, ko)}>{relTime(row.lastReportAt, page.asOf, ko)}</span></div>}
                    {showVersion && <div><span>{labels.version}</span><span className="rc-ver" title={version}>{version}</span></div>}
                    {showStatus && <div><span>{labels.status}</span><span className="rc-status" data-tone={st.tone} title={st.title}><span className="rc-dot" aria-hidden="true" /><span className="rc-status-text">{st.text}</span></span></div>}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : page.items.length === 0 ? empty : (
        <table className="rc-table" aria-label={ko ? "관리 기기" : "Managed devices"}>
          <thead>
            <tr>
              <th scope="col" className="rc-col-check"><input type="checkbox" className="rc-cb" aria-label={ko ? "이 페이지 전체 선택" : "Select all devices on this page"} checked={allOn} disabled={ids.length === 0} onChange={toggleAll} ref={(el) => { if (el) el.indeterminate = someOn && !allOn; }} /></th>
              <th scope="col" className="rc-col-device" aria-sort={ariaSort("name") !== "none" ? ariaSort("name") : ariaSort("os")}>
                <span className="rc-col-device-head">
                  {sortButton("name", labels.name, "header")}
                  {sortButton("os", labels.os, "header")}
                </span>
              </th>
              {showGroup && <th scope="col" className="rc-col-group" aria-sort={ariaSort("group")}>{sortButton("group", labels.group, "header")}</th>}
              {showTime && <th scope="col" className="rc-col-time" aria-sort={ariaSort("lastReportAt")}>{sortButton("lastReportAt", labels.time, "header")}</th>}
              {showVersion && <th scope="col" className="rc-col-version" aria-sort={ariaSort("version")}>{sortButton("version", labels.version, "header")}</th>}
              {showStatus && <th scope="col" className="rc-col-status" aria-sort={ariaSort("status")}>{sortButton("status", labels.status, "header")}</th>}
            </tr>
          </thead>
          <tbody>
            {page.items.map((row) => {
              const selected = selectedId === row.id, st = statusOf(row, page, ko), sub = subtitleOf(row, ko, showOs), group = groupOf(row, ko);
              const time = relTime(row.lastReportAt, page.asOf, ko), abs = absTime(row.lastReportAt, ko);
              const version = versionLabel(row.version, row.lastReportAt, ko);
              const name = displayNameOf(row), fullName = accessibleNameOf(row);
              const label = ko ? `${fullName} 기기 보기` : `View device ${fullName}`;
              return (
                <tr key={row.id} className="rc-row" data-selected={selected} onClick={(e) => pick(e.target, row)}>
                  <td className="rc-col-check"><input type="checkbox" className="rc-cb" checked={checked.includes(row.id)} onChange={() => toggleOne(row.id)} aria-label={ko ? `${fullName} 선택` : `Select ${fullName}`} /></td>
                  <td className="rc-col-device">
                    <button type="button" className="rc-dev" data-device-id={row.id} aria-pressed={selected} aria-label={label} onClick={() => onSelect(row)}>
                      <span className="rc-os" aria-hidden="true" data-fallback={showOs ? undefined : "os"}><OsIcon os={showOs ? row.os : null} size={18} /></span>
                      <span className="rc-dev-text"><strong className="rc-name" data-fallback={showName ? undefined : "name"} title={name}>{name}</strong>{sub !== "" && <span className="rc-sub" title={sub}>{sub}</span>}<AttentionLabels row={row} ko={ko} /></span>
                    </button>
                  </td>
                  {showGroup && <td className="rc-col-group" data-label={labels.group} title={group}><span className="rc-trunc" title={group}>{group}</span></td>}
                  {showTime && <td className="rc-col-time" data-label={labels.time}><span className="rc-time" title={abs}>{time}</span></td>}
                  {showVersion && <td className="rc-col-version" data-label={labels.version}><span className="rc-ver" title={version}>{version}</span></td>}
                  {showStatus && <td className="rc-col-status" data-label={labels.status}><span className="rc-status" data-tone={st.tone} title={st.title}><span className="rc-dot" aria-hidden="true" /><span className="rc-status-text">{st.text}</span></span></td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
