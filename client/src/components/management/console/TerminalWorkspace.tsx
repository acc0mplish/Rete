import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { IconInfo, IconRefresh, IconWarn } from "../../Icons.tsx";
import type { ManagementSession } from "../contracts.ts";
import { ConnectionPanel } from "./ConnectionPanel.tsx";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./terminalWorkspace.css";

export type TerminalWorkspaceProps = { readonly session: ManagementSession; readonly ko: boolean };

type TerminalHost = { readonly id: string; readonly name: string; readonly site: string; readonly group: string | null; readonly generation: number; readonly terminal: boolean; readonly auth: "verified" | null };
type Pane = { readonly id: string; readonly name: string; readonly site: string; readonly group: string | null; readonly generation: number };
type LayoutSize = 1 | 2 | 4;
type ListState = "loading" | "ready" | "unsupported";
type ErrorKind = "auth" | "unexpected" | "network" | "unavailable";
type HostGroup = { readonly key: string; readonly site: string; readonly group: string | null; readonly hosts: TerminalHost[] };

const LAYOUTS: readonly LayoutSize[] = [1, 2, 4];
const EMPTY_PANES: readonly (Pane | null)[] = [null, null, null, null];
const REFRESH_MS = 20_000;

function text(ko: boolean, en: string, kr: string): string { return ko ? kr : en; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isEligible(host: TerminalHost): boolean { return host.terminal && host.auth === "verified"; }

function parseHost(value: unknown): TerminalHost | null {
  if (!isRecord(value)) return null;
  const { id, name, site, group, generation, terminal, desktop, auth, route } = value;
  if (typeof id !== "string" || id.length === 0 || typeof name !== "string" || typeof site !== "string") return null;
  if (group !== null && typeof group !== "string") return null;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  if (typeof terminal !== "boolean" || typeof desktop !== "boolean") return null;
  if (auth !== null && auth !== "verified") return null;
  if (route !== null && route !== "direct" && route !== "relay") return null;
  return { id, name, site, group, generation, terminal, auth };
}

function parseHosts(value: unknown): TerminalHost[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const hosts: TerminalHost[] = [];
  for (const item of value.items) { const parsed = parseHost(item); if (parsed === null) return null; hosts.push(parsed); }
  return hosts;
}

function isStaleAccessCode(code: string): boolean {
  const compact = code.toLowerCase().replace(/[^a-z0-9]/g, "");
  return compact.includes("stale") && (compact.includes("session") || compact.includes("scope"));
}

function errorKind(error: unknown): ErrorKind | "unsupported" {
  let status = 0;
  let code = "";
  if (error instanceof ConsoleError) {
    status = error.status;
    code = error.code;
  } else if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    status = error.status;
    code = error.code;
  } else {
    return "network";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 503) return "unavailable";
  if (status === 404 || status === 405 || status === 501) return "unsupported";
  const lower = code.toLowerCase();
  if (isStaleAccessCode(code)) return "auth";
  if (["unknown", "unsupported", "not_found", "not-found", "unimplemented"].some(part => lower.includes(part))) return "unsupported";
  if (["scope", "forbidden", "unauthorized", "permission", "access_denied"].some(part => lower.includes(part))) return "auth";
  return status === 400 || status === 502 ? "unexpected" : "network";
}

function sessionIdentity(session: ManagementSession): string {
  const raw = session as unknown as { sessionRevision?: unknown; principal?: unknown };
  let identity = "";
  try { identity = JSON.stringify([raw.principal ?? null, session.permissions ?? null]); } catch { identity = ""; }
  return JSON.stringify([session.scopeRevision, raw.sessionRevision ?? null, identity]);
}

function reconcilePanes(panes: readonly (Pane | null)[], hosts: readonly TerminalHost[]): readonly (Pane | null)[] {
  let changed = false;
  const next = panes.map(pane => {
    if (pane === null) return null;
    const match = hosts.find(host => host.id === pane.id);
    if (match === undefined || !isEligible(match) || match.generation !== pane.generation) { changed = true; return null; }
    if (match.name === pane.name && match.site === pane.site && match.group === pane.group) return pane;
    changed = true; return { ...pane, name: match.name, site: match.site, group: match.group };
  });
  return changed ? next : panes;
}

function describeError(kind: ErrorKind, ko: boolean): string {
  if (kind === "auth") return text(ko, "Your session expired or you lack permission. Sign in again or check access.", "세션이 만료되었거나 권한이 없습니다. 다시 로그인하거나 권한을 확인하세요.");
  if (kind === "unexpected") return text(ko, "The server returned an unexpected host list.", "서버가 예상하지 못한 호스트 목록을 반환했습니다.");
  if (kind === "unavailable") return text(ko, "The host list is temporarily unavailable. Try again shortly.", "호스트 목록을 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도하세요.");
  return text(ko, "Could not reach the server. Check the connection and try again.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.");
}

export function TerminalWorkspace({ session, ko }: TerminalWorkspaceProps) {
  const api = useConsoleApi();
  const titleId = useId();
  const unsupportedId = useId();
  const admin = session.principal.role === "admin" && session.permissions.organization === true;
  const identity = sessionIdentity(session);
  const [hosts, setHosts] = useState<readonly TerminalHost[] | null>(null);
  const [total, setTotal] = useState(0);
  const [listState, setListState] = useState<ListState>("loading");
  const [error, setError] = useState<ErrorKind | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [panes, setPanes] = useState<readonly (Pane | null)[]>(EMPTY_PANES);
  const [layout, setLayout] = useState<LayoutSize>(1);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const [stars, setStars] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [permissionLocked, setPermissionLocked] = useState(true);
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const paneRefs = useRef<Array<HTMLDivElement | null>>([]);
  const hostSearchRef = useRef<HTMLInputElement | null>(null);

  const denyAccess = useCallback(() => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    inFlightRef.current = false;
    setRefreshing(false);
    setHosts(null);
    setTotal(0);
    setPanes(EMPTY_PANES);
    setActive(0);
    setListState("ready");
    setPermissionLocked(true);
    setError("auth");
  }, []);

  const locked = listState === "loading" || permissionLocked;
  const checking = listState === "loading" || (permissionLocked && error === null);

  async function fetchHosts(initial: boolean) {
    if (!admin || inFlightRef.current) return;
    inFlightRef.current = true; controllerRef.current?.abort();
    const controller = new AbortController(); controllerRef.current = controller;
    const seq = ++seqRef.current;
    setRefreshing(true);
    if (initial) { setHosts(null); setTotal(0); setListState("loading"); }
    setError(null);
    try {
      const raw = await api<unknown>("connection.list", {}, controller.signal);
      if (seq !== seqRef.current || controller.signal.aborted) return;
      const parsed = parseHosts(raw);
      if (parsed === null) {
        setPermissionLocked(false);
        if (initial) { setHosts(null); setTotal(0); }
        setListState("ready"); setError("unexpected"); return;
      }
      const eligible = parsed.filter(isEligible);
      setPermissionLocked(false);
      setHosts(eligible); setTotal(parsed.length); setListState("ready"); setError(null);
      setPanes(previous => reconcilePanes(previous, eligible));
    } catch (caught) {
      if (seq !== seqRef.current || controller.signal.aborted) return;
      const kind = errorKind(caught);
      if (kind === "auth") { denyAccess(); return; }
      if (kind === "unsupported") {
        setPermissionLocked(false);
        setHosts(null); setTotal(0); setPanes(EMPTY_PANES); setActive(0); setListState("unsupported"); setError(null); return;
      }
      if (initial) { setHosts(null); setTotal(0); }
      setListState("ready"); setError(kind);
    } finally {
      if (seq === seqRef.current) { inFlightRef.current = false; controllerRef.current = null; setRefreshing(false); }
    }
  }

  useEffect(() => {
    seqRef.current += 1; controllerRef.current?.abort(); controllerRef.current = null; inFlightRef.current = false;
    setPanes(EMPTY_PANES); setActive(0); setHosts(null); setTotal(0); setError(null); setRefreshing(false); setPermissionLocked(true); setListState(admin ? "loading" : "ready");
    if (!admin) return;
    void fetchHosts(true);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !inFlightRef.current) void fetchHosts(false);
    }, REFRESH_MS);
    return () => {
      window.clearInterval(timer); seqRef.current += 1; controllerRef.current?.abort(); controllerRef.current = null; inFlightRef.current = false;
    };
    // Reloads only when the signed-in identity, scope, permissions, or API changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, admin, api]);

  function toggleSet(setter: typeof setStars, value: string) {
    setter(previous => { const next = new Set(previous); if (next.has(value)) next.delete(value); else next.add(value); return next; });
  }
  function focusPane(index: number) {
    if (locked) return;
    const clamped = Math.max(0, Math.min(layout - 1, index));
    setActive(clamped); paneRefs.current[clamped]?.focus();
  }
  function focusHostList(targetIndex?: number) {
    if (locked) return;
    if (targetIndex !== undefined) setActive(targetIndex);
    hostSearchRef.current?.focus();
  }
  function changeLayout(next: LayoutSize) {
    if (locked) return;
    setLayout(next); setActive(current => Math.min(current, next - 1));
  }
  function assignHost(host: TerminalHost) {
    if (locked) return;
    setPanes(previous => previous.map((pane, index) => index === active
      ? { id: host.id, name: host.name, site: host.site, group: host.group, generation: host.generation } : pane));
  }
  function clearPane(index: number) {
    if (locked) return;
    setPanes(previous => previous.map((pane, at) => at === index ? null : pane)); setActive(index);
  }
  function paneColumns(): number {
    if (layout <= 1) return 1;
    const rects: DOMRect[] = [];
    for (let i = 0; i < layout; i += 1) {
      const element = paneRefs.current[i];
      if (element === null || element === undefined) break;
      rects.push(element.getBoundingClientRect());
    }
    if (rects.length === layout && rects.some(rect => rect.top !== 0 || rect.left !== 0)) {
      const firstTop = rects[0].top;
      let count = 0;
      for (const rect of rects) {
        if (Math.abs(rect.top - firstTop) <= 1) count += 1;
      }
      if (count >= 1) return Math.max(1, Math.min(layout, count));
    }
    if (typeof window !== "undefined") {
      if (window.innerWidth <= 760) return 1;
      try {
        if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches) return 1;
      } catch {
        // Layout falls back to the desktop two-column assumption.
      }
    }
    return 2;
  }
  function onPaneKeyDown(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (event.target !== event.currentTarget || locked || index >= layout) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setActive(index);
      return;
    }
    const key = event.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "ArrowUp" && key !== "ArrowDown") return;
    const columns = paneColumns();
    const column = index % columns;
    const row = Math.floor(index / columns);
    if (key === "ArrowRight") {
      if (column + 1 >= columns) return;
      const next = index + 1;
      if (next >= layout) return;
      event.preventDefault();
      focusPane(next);
      return;
    }
    if (key === "ArrowLeft") {
      event.preventDefault();
      if (column === 0) {
        focusHostList(index);
        return;
      }
      focusPane(index - 1);
      return;
    }
    if (key === "ArrowUp") {
      event.preventDefault();
      if (row === 0) {
        focusHostList(index);
        return;
      }
      focusPane(index - columns);
      return;
    }
    const next = index + columns;
    if (next >= layout) return;
    event.preventDefault();
    focusPane(next);
  }

  const commandReason = text(ko, "Live command routing is not supported yet.", "실시간 명령 라우팅은 아직 지원되지 않습니다.");
  const refreshLabel = text(ko, "Refresh approved hosts", "승인된 호스트 새로고침");
  const splitLabel = (size: LayoutSize) => text(ko, `${size} pane split`, `${size}분할`);
  const q = query.trim().toLowerCase();
  const visibleHosts = (hosts ?? []).filter(host => q === "" || host.name.toLowerCase().includes(q) || host.site.toLowerCase().includes(q) || (host.group ?? "").toLowerCase().includes(q));
  const groupMap = new Map<string, HostGroup>();
  for (const host of visibleHosts) {
    const key = `${host.site}\u0000${host.group ?? ""}`;
    const bucket = groupMap.get(key);
    if (bucket !== undefined) bucket.hosts.push(host);
    else groupMap.set(key, { key, site: host.site, group: host.group, hosts: [host] });
  }
  const hostGroups = [...groupMap.values()].sort((a, b) => a.site.localeCompare(b.site) || (a.group ?? "").localeCompare(b.group ?? ""));
  const starredHosts = visibleHosts.filter(host => stars.has(host.id));
  const activePane = panes[active] ?? null;
  const hiddenAssignedCount = panes.reduce((count, pane, index) => count + (index >= layout && pane !== null ? 1 : 0), 0);
  const eligibleCount = hosts?.length ?? 0;
  const listReady = listState === "ready" && error === null && hosts !== null;
  const countLabel = listReady ? String(eligibleCount) : "—";

  const statusLabel = !admin ? text(ko, "Administrators only", "관리자 전용")
    : checking ? text(ko, "Checking eligible hosts…", "연결 가능 호스트 확인 중…")
      : listState === "unsupported" ? text(ko, "Unavailable on this server", "이 서버에서 사용할 수 없음")
        : error === "unavailable" || (error !== null && hosts === null) ? text(ko, "Host list unavailable", "호스트 목록을 불러오지 못함")
          : error !== null ? text(ko, "Host list may be stale · not live", "호스트 목록이 오래되었을 수 있음 · 실시간 아님")
            : hosts === null ? text(ko, "Host list unavailable", "호스트 목록을 불러오지 못함")
              : text(ko, `${eligibleCount}/${total} eligible · not live`, `연결 가능 ${eligibleCount}/${total} · 실시간 아님`);

  const sideNote = listState === "unsupported"
    ? text(ko, "This server does not provide the Remote CLI host list.", "이 서버에서는 원격 CLI 호스트 목록을 제공하지 않습니다.")
    : checking
      ? text(ko, "Loading approved hosts…", "승인된 호스트를 불러오는 중…")
      : hosts === null ? text(ko, "Host list unavailable.", "호스트 목록을 사용할 수 없습니다.") : null;
  const emptyNote = hosts !== null && visibleHosts.length === 0
    ? (hosts.length === 0
      ? text(ko, "No eligible approved hosts.", "연결 가능한 승인 호스트가 없습니다.")
      : q !== "" ? text(ko, "No hosts match your search.", "검색과 일치하는 호스트가 없습니다.") : text(ko, "No eligible approved hosts.", "연결 가능한 승인 호스트가 없습니다."))
    : null;
  const emptyPaneNote = listState === "unsupported"
    ? text(ko, "Remote CLI handoff panes are unavailable on this server.", "이 서버에서는 원격 CLI 인계 창을 사용할 수 없습니다.")
    : error === "auth"
      ? text(ko, "Access changed. Sign in again or check permission before a host can be assigned.", "권한이 변경되었습니다. 호스트를 할당하려면 다시 로그인하거나 권한을 확인하세요.")
      : checking
        ? text(ko, "Loading approved hosts before a host can be assigned.", "호스트를 할당하기 전에 승인된 호스트를 불러오는 중입니다.")
        : hosts === null
          ? text(ko, "No host list is available yet. A host can be assigned when the list loads.", "아직 호스트 목록을 사용할 수 없습니다. 목록을 불러오면 호스트를 할당할 수 있습니다.")
          : hosts.length === 0
            ? text(ko, "No eligible approved host is available to assign.", "할당할 수 있는 승인된 호스트가 없습니다.")
            : q !== "" && visibleHosts.length === 0
              ? text(ko, "No approved host matches the current search. Clear the search to assign a host.", "현재 검색과 일치하는 승인된 호스트가 없습니다. 호스트를 할당하려면 검색을 지우세요.")
              : text(ko, "Choose an approved host from the host list to open a handoff pane.", "호스트 목록에서 승인된 호스트를 선택해 인계 창을 여세요.");
  const handoffNotice = text(ko,
    "Remote CLI only starts a handoff to an approved host. Device consent and the separate administrator approval are handled in the existing panel; live shells and command routing are not supported yet.",
    "원격 CLI는 승인된 호스트로의 인계만 시작합니다. 기기 동의와 별도 관리자 승인은 기존 패널에서 처리하며, 실시간 셸과 명령 라우팅은 아직 지원되지 않습니다.");

  const renderHost = (host: TerminalHost) => {
    const starred = stars.has(host.id);
    return (
      <li key={host.id} className="rc-term__host-row">
        <button type="button" className="rc-term__host" data-testid={`terminal-host-${host.id}`} aria-pressed={activePane?.id === host.id} title={`${host.name} · v${host.generation}`} onClick={() => assignHost(host)}><span className="rc-term__host-name">{host.name}</span><span className="rc-term__host-gen">v{host.generation}</span></button>
        <button type="button" className="rc-term__star" data-testid={`terminal-star-${host.id}`} aria-pressed={starred} aria-label={text(ko, starred ? `Unstar ${host.name}` : `Star ${host.name}`, starred ? `${host.name} 즐겨찾기 해제` : `${host.name} 즐겨찾기`)} onClick={() => toggleSet(setStars, host.id)}><span aria-hidden="true">{starred ? "★" : "☆"}</span></button>
      </li>
    );
  };
  const renderFolder = (key: string, label: string, items: readonly TerminalHost[]) => {
    const open = !collapsed.has(key);
    return (
      <div key={key} className="rc-term__folder" data-open={open ? "true" : "false"}>
        <button type="button" className="rc-term__folder-btn" data-testid="terminal-folder" data-folder={key} aria-expanded={open} onClick={() => toggleSet(setCollapsed, key)}>
          <span className="rc-term__caret" aria-hidden="true">{open ? "▾" : "▸"}</span><span className="rc-term__folder-name">{label}</span><span className="rc-term__count">{items.length}</span>
        </button>
        {open && <ul className="rc-term__host-list">{items.map(renderHost)}</ul>}
      </div>
    );
  };

  return (
    <section className="rc-term" aria-labelledby={titleId} data-testid="terminal-workspace" data-locked={locked ? "true" : "false"} lang={ko ? "ko" : "en"}>
      <header className="rc-term__head">
        <div className="rc-term__heading">
          <h2 className="rc-term__title" id={titleId}>{text(ko, "Remote CLI", "원격 CLI")}</h2>
          <p className="rc-term__status" role="status" data-testid="terminal-status" data-tone={admin && listReady && eligibleCount > 0 ? "ok" : "idle"}>
            <span className="rc-term__dot" aria-hidden="true" /><span>{statusLabel}</span>
          </p>
        </div>
        <div className="rc-term__toolbar">
          <div className="rc-term__splits" role="group" aria-label={text(ko, "Split layout", "분할 레이아웃")}>
            {LAYOUTS.map(size => <button key={size} type="button" className="rc-term__split" data-testid={`terminal-layout-${size}`} aria-pressed={layout === size} aria-label={splitLabel(size)} title={splitLabel(size)} disabled={!admin || locked} onClick={() => changeLayout(size)}>{size}</button>)}
          </div>
          <button type="button" className="rc-term__tool" data-testid="terminal-return-active" disabled={!admin || locked} onClick={() => focusPane(active)}>{text(ko, "Return to active pane", "활성 창으로")}</button>
          <button type="button" className="rc-term__refresh" data-testid="terminal-refresh" disabled={!admin || refreshing || listState === "loading"} aria-label={refreshLabel} title={refreshLabel} onClick={() => { void fetchHosts(hosts === null); }}><IconRefresh size={14} /></button>
        </div>
      </header>
      <p className="rc-term__notice"><IconInfo size={13} /><span>{handoffNotice}</span></p>
      {!admin ? (
        <p className="rc-term__gate" role="status" data-testid="terminal-gate">{text(ko, "Only organization administrators can use the Remote CLI workspace.", "조직 관리자만 원격 CLI 작업 공간을 사용할 수 있습니다.")}</p>
      ) : (
        <div className="rc-term__layout">
          <aside className="rc-term__side" aria-label={text(ko, "Approved hosts", "승인된 호스트")}>
            <div className="rc-term__side-head"><strong>{text(ko, "Approved hosts", "승인된 호스트")}</strong><span className="rc-term__side-count">{countLabel}</span></div>
            <input ref={hostSearchRef} type="search" className="rc-term__search" data-testid="terminal-search" value={query} autoComplete="off" disabled={locked} onChange={event => setQuery(event.target.value)} aria-label={text(ko, "Search hosts", "호스트 검색")} placeholder={text(ko, "Search hosts", "호스트 검색")} />
            {sideNote !== null && <p className="rc-term__side-note" data-testid={listState === "unsupported" ? "terminal-unsupported" : undefined}>{sideNote}</p>}
            {hosts !== null && starredHosts.length > 0 && renderFolder("__starred__", text(ko, "Starred", "즐겨찾기"), starredHosts)}
            {hosts !== null && hostGroups.map(group => renderFolder(group.key, `${group.site} · ${group.group ?? text(ko, "No group", "그룹 없음")}`, group.hosts))}
            {emptyNote !== null && <p className="rc-term__side-note">{emptyNote}</p>}
          </aside>
          <div className="rc-term__main">
            <div className="rc-term__controls" role="group" aria-label={text(ko, "Terminal controls", "터미널 제어")}>
              <button type="button" className="rc-term__control" data-testid="terminal-command-broadcast" disabled aria-describedby={unsupportedId} title={commandReason}>{text(ko, "Broadcast", "브로드캐스트")}</button>
              <button type="button" className="rc-term__control" data-testid="terminal-command-input" disabled aria-describedby={unsupportedId} title={commandReason}>{text(ko, "Input", "입력")}</button>
              <button type="button" className="rc-term__control" data-testid="terminal-command-quick" disabled aria-describedby={unsupportedId} title={commandReason}>{text(ko, "Quick commands", "빠른 명령")}</button>
              <span className="rc-term__control-reason" id={unsupportedId}>{commandReason}</span>
            </div>
            {error !== null && (
              <div className="rc-term__error" role="alert" data-testid="terminal-error">
                <IconWarn size={15} /><p>{describeError(error, ko)}</p>
                <button type="button" data-testid="terminal-retry" disabled={refreshing} onClick={() => { void fetchHosts(hosts === null); }}>{text(ko, "Try again", "다시 시도")}</button>
              </div>
            )}
            {hiddenAssignedCount > 0 && (
              <p className="rc-term__control-reason" role="status" data-testid="terminal-hidden-panes">
                {text(ko, `${hiddenAssignedCount} assigned pane${hiddenAssignedCount === 1 ? "" : "s"} hidden by the current split layout. Choose a larger split to view.`, `현재 분할 레이아웃에서 할당된 창 ${hiddenAssignedCount}개가 숨겨져 있습니다. 더 큰 분할을 선택하세요.`)}
              </p>
            )}
            <div className="rc-term__grid" data-layout={layout} role="group" aria-label={text(ko, "Handoff panes", "인계 창")}>
              {panes.map((pane, index) => {
                const offLayout = index >= layout;
                if (offLayout && pane === null) return null;
                return (
                  <div key={index} className="rc-term__pane" data-testid={`terminal-pane-${index}`} data-active={!offLayout && index === active ? "true" : "false"} data-empty={pane === null ? "true" : "false"} role="group" aria-label={pane !== null ? text(ko, `Pane ${index + 1}: ${pane.name}`, `${index + 1}번 창: ${pane.name}`) : text(ko, `Pane ${index + 1}: empty`, `${index + 1}번 창: 비어 있음`)} hidden={offLayout || undefined} aria-hidden={offLayout || undefined} inert={offLayout || undefined} style={offLayout ? { display: "none" } : undefined} tabIndex={locked || offLayout ? -1 : 0} ref={element => { paneRefs.current[index] = offLayout ? null : element; }} onPointerDown={() => { if (!locked && !offLayout) setActive(index); }} onKeyDown={event => onPaneKeyDown(event, index)}>
                    <header className="rc-term__pane-head">
                      <div className="rc-term__pane-title">
                        <span className="rc-term__pane-index" aria-hidden="true">{index + 1}</span>
                        {pane !== null ? (<>
                          <strong className="rc-term__pane-host">{pane.name}</strong><span className="rc-term__pane-gen">v{pane.generation}</span>
                          <span className="rc-term__pane-status">{text(ko, "Handoff only", "인계 전용")}</span>
                        </>) : <span className="rc-term__pane-empty">{text(ko, "No host assigned", "할당된 호스트 없음")}</span>}
                      </div>
                      <div className="rc-term__pane-actions">
                        <button type="button" className="rc-term__pane-btn" data-testid={`terminal-pane-hosts-${index}`} disabled={locked} aria-label={text(ko, `Go to host list from pane ${index + 1}`, `${index + 1}번 창에서 호스트 목록으로`)} onClick={() => focusHostList(index)}>{text(ko, "Hosts", "호스트")}</button>
                        {pane !== null && <button type="button" className="rc-term__pane-btn" data-testid={`terminal-pane-close-${index}`} disabled={locked} aria-label={text(ko, `Close pane ${index + 1}`, `${index + 1}번 창 닫기`)} onClick={() => clearPane(index)}>{text(ko, "Close", "닫기")}</button>}
                      </div>
                    </header>
                    {pane !== null ? (
                      <div className="rc-term__pane-body">
                        <p className="rc-term__pane-meta">{pane.site}{pane.group !== null ? ` · ${pane.group}` : ""} · {text(ko, "Not connected — not a live session", "연결 전 — 실시간 세션 아님")}</p>
                        <ConnectionPanel key={`${pane.id}:${pane.generation}`} session={session} row={{ id: pane.id }} admin={admin} ko={ko} terminalOnly expectedGeneration={pane.generation} onPermissionDenied={denyAccess} />
                      </div>
                    ) : (
                      <div className="rc-term__pane-body rc-term__pane-body--empty"><p>{emptyPaneNote}</p></div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
