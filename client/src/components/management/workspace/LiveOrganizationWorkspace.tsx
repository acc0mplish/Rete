import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import {
  canControlReports, canViewAssignedDevices, dutyLabel, workspaceDuty, type WorkspaceDuty,
} from "../../../../management/workspace/duties.ts";
import { clientQuery, DEFAULT_PAGE_SIZE } from "../contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRecord, DeviceRow, Inventory, InventoryError, LiveInventoryRequest,
  LoadState, LoginState, ManagementSession,
} from "../contracts.ts";
import { LoginView } from "../LoginView.tsx";
import { ReportReview } from "../organizationReportControl/ReportReview.tsx";
import { SupportTickets } from "./SupportTickets.tsx";
import { Monitoring } from './Monitoring.tsx';
import { TeamDirectory } from './TeamDirectory.tsx';
import { LiveRooms } from "../../LiveRooms.tsx";
import { ConsoleRoot } from "../console/ConsoleRoot.tsx";
import { LiveReportSummary, LiveDeviceStatus } from "./LiveDeviceStatus.tsx";
import "../klic.css";
import "./workspace.css";

const DEFAULT_FILTERS: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};

type InventorySlice = Pick<Inventory<LiveInventoryRequest>, "listClients" | "getDevice">;
type PageState =
  | { kind: "loading" }
  | { kind: "ready"; page: ClientPage }
  | { kind: "error"; error: InventoryError };
type DetailState =
  | { kind: "idle" | "loading" }
  | { kind: "ready"; device: DeviceRecord }
  | { kind: "error"; error: InventoryError };

export type LiveOrganizationWorkspaceProps = {
  readonly inventory: Inventory<LiveInventoryRequest>;
  readonly liveSession: LoadState<ManagementSession>;
  readonly sessionRevision?: string;
  readonly sessionExpiryWarning?: boolean;
  readonly blocked?: LoginState;
  readonly onSignIn: () => void;
  readonly onLogout: () => void;
  readonly onRefresh: () => void;
  readonly onSessionLost?: () => void;
};

function pageErrorText(error: InventoryError): string {
  if (error.status === 401) return "세션이 만료되었습니다. 다시 로그인하세요.";
  if (error.status === 403) return "접근 권한이 없습니다.";
  if (error.status === 404) return "기기를 찾을 수 없습니다.";
  return "기기 목록을 불러오지 못했습니다.";
}

function WorkspaceBody({ inventory, session, duty, sessionRevision, sessionExpiryWarning, onLogout, onRefresh, onSessionLost }: {
  readonly inventory: InventorySlice;
  readonly session: ManagementSession;
  readonly duty: WorkspaceDuty;
  readonly sessionRevision?: string;
  readonly sessionExpiryWarning?: boolean;
  readonly onLogout: () => void;
  readonly onRefresh: () => void;
  readonly onSessionLost?: () => void;
}) {
  const listHeading = useId();
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const [pageVersion, setPageVersion] = useState(0);
  // Opaque cursor history; index 0 is page 1 (no cursor), each push advances one page.
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [pageState, setPageState] = useState<PageState>({ kind: "loading" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailVersion, setDetailVersion] = useState(0);
  const [detailState, setDetailState] = useState<DetailState>({ kind: "idle" });
  const canControl = canControlReports(session);
  const cursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : null;
  const pageNumber = cursorStack.length + 1;

  function resetPaging() {
    setSelectedId(null);
    setCursorStack([]);
    setPageVersion(value => value + 1);
  }

  function refreshAll() {
    resetPaging();
    setReloadVersion(value => value + 1);
    setDetailVersion(value => value + 1);
    onRefresh();
  }

  function goNext() {
    if (pageState.kind !== "ready") return;
    const next = pageState.page.nextCursor;
    if (!next || next.trim().length === 0 || cursorStack.includes(next)) return;
    setSelectedId(null);
    setCursorStack([...cursorStack, next]);
  }

  function goPrevious() {
    if (pageState.kind === "loading" || cursorStack.length === 0) return;
    setSelectedId(null);
    setCursorStack(cursorStack.slice(0, -1));
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    setPageState({ kind: "loading" });
    const filters: ClientFilters = { ...DEFAULT_FILTERS, q: submitted };
    void inventory.listClients(clientQuery(filters, cursor, DEFAULT_PAGE_SIZE), {
      scopeRevision: session.scopeRevision,
      signal: controller.signal,
    }).then(result => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.error.status === 401) onRefresh();
        setPageState({ kind: "error", error: result.error });
        return;
      }
      if (result.data.scopeRevision !== session.scopeRevision) {
        setPageState({ kind: "error", error: { status: 403, code: "forbidden" } });
        return;
      }
      setPageState({ kind: "ready", page: result.data });
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPageState({ kind: "error", error: { status: 503, code: "unavailable" } });
      }
    });
    return () => controller.abort();
  }, [cursor, inventory, onRefresh, pageVersion, reloadVersion, session.scopeRevision, submitted]);

  useLayoutEffect(() => {
    if (!selectedId || !canControl) {
      setDetailState({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    setDetailState({ kind: "loading" });
    void inventory.getDevice(selectedId, {
      scopeRevision: session.scopeRevision,
      signal: controller.signal,
    }).then(result => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.error.status === 401) onRefresh();
        setDetailState({ kind: "error", error: result.error });
        return;
      }
      if (result.data.scopeRevision !== session.scopeRevision || result.data.device.id !== selectedId) {
        setDetailState({ kind: "error", error: { status: 403, code: "forbidden" } });
        return;
      }
      setDetailState({ kind: "ready", device: result.data.device });
    }).catch(() => {
      if (!controller.signal.aborted) {
        setDetailState({ kind: "error", error: { status: 503, code: "unavailable" } });
      }
    });
    return () => controller.abort();
  }, [canControl, detailVersion, inventory, onRefresh, selectedId, session.scopeRevision]);

  const rows: readonly DeviceRow[] = pageState.kind === "ready" ? pageState.page.items : [];
  const total = pageState.kind === "ready" ? pageState.page.total : 0;
  const totalPages = pageState.kind === "ready"
    ? Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE)) : null;
  const nextCursor = pageState.kind === "ready" ? pageState.page.nextCursor : null;
  const loading = pageState.kind === "loading";
  const canGoPrevious = !loading && cursorStack.length > 0;
  const canGoNext = !loading && pageState.kind === "ready" && nextCursor !== null
    && nextCursor.trim().length > 0 && !cursorStack.includes(nextCursor);
  const heading = duty === "admin" ? "조직 관리" : "내 담당 기기";

  return (
    <main className="rete-ms org-workspace org-workspace-live" data-testid="workspace-ready" data-duty={duty} lang="ko">
      <div className="org-workspace__shell">
        <header className="org-workspace__header">
          <div className="org-workspace__heading">
            <div className="org-workspace__brand">
              <strong>Rete</strong>
              <span className="org-workspace__marker">{dutyLabel(duty)}</span>
            </div>
            <h1>{heading}</h1>
            <p>{session.organization.label}</p>
          </div>
          <div className="org-workspace__identity">
            <strong>{session.principal.label}</strong>
            <span>{dutyLabel(duty)}</span>
            <button type="button" className="org-button" data-testid="workspace-refresh"
              onClick={refreshAll}>새로고침</button>
            <button type="button" className="org-workspace__logout" data-testid="workspace-logout"
              onClick={onLogout}>로그아웃</button>
          </div>
        </header>
        {sessionExpiryWarning && <p className="rete-ms-session-expiry" data-testid="session-expiry" role="status">
          로그인이 5분 이내에 만료됩니다. 편집 중인 내용을 저장하세요.
        </p>}
        <section className="org-workspace__panels" data-testid="scoped-devices" aria-labelledby={listHeading}>
          <div>
            <div className="org-workspace__header">
              <h2 id={listHeading}>{canControl ? "관리 기기" : "담당 기기"}</h2>
            </div>
            <form className="org-devices__search" role="search" aria-label="기기 검색" onSubmit={event => {
              event.preventDefault();
              setSubmitted(input.trim());
              resetPaging();
            }}>
              <label className="org-devices__field">
                기기 이름 또는 ID 검색
                <input type="search" maxLength={200} autoComplete="off" data-testid="scoped-search"
                  value={input} onChange={event => setInput(event.target.value)} />
              </label>
              <button type="submit" className="org-button" data-testid="scoped-submit">검색</button>
              <button type="button" className="org-button" data-testid="scoped-reload"
                onClick={() => { refreshAll(); }}>다시 불러오기</button>
            </form>
            <p className="org-devices__status" data-testid="scoped-status"
              data-state={pageState.kind === "ready" ? "ready" : pageState.kind}
              role="status" aria-live="polite" aria-atomic="true">
              {pageState.kind === "loading" ? "기기를 불러오는 중입니다."
                : pageState.kind === "ready" ? (total > 0 ? `기기 ${total}대` : "조건에 맞는 기기가 없습니다.")
                : pageErrorText(pageState.error)}
            </p>
            {pageState.kind === "error" && <p role="alert">
              {pageErrorText(pageState.error)}{" "}
              <button type="button" className="org-button" onClick={refreshAll}>다시 시도</button>
            </p>}
            <nav className="org-workspace__pager" aria-label="기기 목록 페이지">
              <button type="button" className="org-button" data-testid="workspace-page-prev"
                disabled={!canGoPrevious} onClick={goPrevious}>이전</button>
              <span aria-live="polite">
                {pageNumber}{totalPages !== null ? ` / ${totalPages}` : ""}
              </span>
              <button type="button" className="org-button" data-testid="workspace-page-next"
                disabled={!canGoNext} onClick={goNext}>다음</button>
            </nav>
            {pageState.kind === "ready" && <LiveReportSummary page={pageState.page} />}
            {rows.length > 0 && <ul className="org-devices__list" role="list">
              {rows.map(row => <li key={row.id} className="org-devices__row" data-testid={`scoped-row-${row.id}`}>
                <div className="org-devices__identity"><strong>{row.name}</strong><span>ID {row.id}</span></div>
                <div className="org-devices__scope">
                  <span>사업장 {row.site.label}</span>
                  <span>그룹 {row.group?.label ?? "-"}</span>
                </div>
                <LiveDeviceStatus row={row} />
                {canControl && <button type="button" className="org-button" data-testid={`scoped-open-${row.id}`}
                  aria-label={`보고 제어 · ${row.name} (${row.id})`}
                  onClick={() => setSelectedId(row.id)}>보고 제어</button>}
              </li>)}
            </ul>}
            {canControl && selectedId && <section className="org-workspace__detail" data-testid="workspace-device-detail"
              aria-label="기기 보고 제어">
              {detailState.kind === "loading" && <p role="status">기기 정보를 불러오는 중입니다.</p>}
              {detailState.kind === "error" && <p role="alert">
                {pageErrorText(detailState.error)}{" "}
                <button type="button" className="org-button" onClick={() => setDetailVersion(value => value + 1)}>
                  다시 조회
                </button>
              </p>}
              {detailState.kind === "ready" && <>
                <h3>{detailState.device.name} <span>({detailState.device.id})</span></h3>
                {detailState.device.reportControl
                  ? <ReportReview
                    key={JSON.stringify([detailState.device.id, detailState.device.reportControl.generation,
                      detailState.device.reportControl.revision])}
                    control={detailState.device.reportControl}
                    organizationId={session.organization.id}
                    scopeRevision={session.scopeRevision}
                    deviceName={detailState.device.name}
                    onChanged={() => {
                      setDetailVersion(value => value + 1);
                      setReloadVersion(value => value + 1);
                    }}
                    onConflict={() => {
                      setDetailVersion(value => value + 1);
                      setReloadVersion(value => value + 1);
                    }}
                    onEnded={onRefresh} />
                  : <p role="status">보고 제어 정보가 없습니다.</p>}
              </>}
            </section>}
          </div>
        </section>
        <SupportTickets session={session} onSessionLost={onRefresh} />
        {session.permissions.organization && <TeamDirectory session={session} sessionRevision={sessionRevision}
          onSessionLost={onSessionLost} />}
        {session.permissions.organization && <Monitoring session={session} onSessionLost={onSessionLost} />}
        <LiveRooms key={session.scopeRevision} ko={true} revision={session.scopeRevision} />
      </div>
    </main>
  );
}

export function LiveOrganizationWorkspace({
  inventory, liveSession, sessionRevision, sessionExpiryWarning, blocked, onSignIn, onLogout, onRefresh,
  onSessionLost,
}: LiveOrganizationWorkspaceProps) {
  const [contact, setContact] = useState(false);
  const error = liveSession.kind === "error" ? liveSession.error : null;
  const account = liveSession.kind === "ready" && !blocked ? liveSession.data : null;
  // Limit automatic session-lost refreshes to once per identity/scope so a
  // background session refresh cannot re-arm the legacy panels into a loop.
  const sessionLostRef = useRef(onSessionLost);
  const accountRef = useRef<ManagementSession | null>(account);
  const lostKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    sessionLostRef.current = onSessionLost;
    return () => { sessionLostRef.current = undefined; };
  }, [onSessionLost]);
  useLayoutEffect(() => {
    accountRef.current = account;
    if (!account) lostKeyRef.current = null;
  }, [account]);
  const reportSessionLost = useCallback(() => {
    const callback = sessionLostRef.current;
    const current = accountRef.current;
    if (!callback || !current) return;
    const key = JSON.stringify([current.organization.id, current.principal.id, current.principal.role,
      current.scopeRevision, current.permissions.clients, current.permissions.organization]);
    if (lostKeyRef.current === key) return;
    lostKeyRef.current = key;
    callback();
  }, []);

  if (!account) {
    const loginState: LoginState = blocked ?? (error?.status === 401 ? { kind: "signed-out" }
      : error?.code === "no-membership" ? { kind: "no-membership" }
      : error?.status === 403 ? { kind: "forbidden" }
      : error ? { kind: "error", error }
      : { kind: "checking" });
    return <main className="rete-ms org-workspace org-workspace-live" data-testid="workspace-live">
      <LoginView state={loginState} onSignIn={onSignIn} onRetry={blocked ? onLogout : onRefresh}
        onContactAdmin={() => setContact(true)} />
      {contact && <p className="rete-ms-contact" role="status">소속 조직 관리자에게 콘솔 접근 권한을 요청하세요.</p>}
    </main>;
  }

  const duty = workspaceDuty(account);
  const rawDuty: unknown = "duty" in account ? account.duty : undefined;
  const dutyRole = rawDuty !== null && typeof rawDuty === "object" && "role" in rawDuty
    ? rawDuty.role : undefined;
  // Remount on any role or scope change so the list and report buttons are re-read.
  const sessionKey = JSON.stringify([account.organization.id, account.principal.id, account.principal.role,
    account.scopeRevision, sessionRevision ?? null, account.permissions.clients, account.permissions.organization,
    rawDuty]);
  if (import.meta.env.VITE_RETE_REDESIGN === "1") {
    const restrictedViewerDuty = account.principal.role === "viewer"
      && account.permissions.clients === false
      && account.permissions.organization === false
      && (dutyRole === "employee" || dutyRole === "delegate");
    if (restrictedViewerDuty || (duty && canViewAssignedDevices(account))) {
      return <ConsoleRoot key={sessionKey} inventory={inventory} session={account} liveSession={liveSession}
        sessionRevision={sessionRevision} sessionExpiryWarning={sessionExpiryWarning} blocked={blocked}
        onSignIn={onSignIn} onLogout={onLogout} onRefresh={onRefresh} onSessionLost={onSessionLost} />;
    }
  }
  if (!duty || !canViewAssignedDevices(account)) {
    return <main className="rete-ms org-workspace org-workspace-live" data-testid="workspace-live">
      <LoginView state={{ kind: "forbidden" }} onSignIn={onSignIn} onRetry={onRefresh}
        onContactAdmin={() => setContact(true)} />
      {contact && <p className="rete-ms-contact" role="status">소속 조직 관리자에게 콘솔 접근 권한을 요청하세요.</p>}
    </main>;
  }

  return <WorkspaceBody key={sessionKey} inventory={inventory} session={account} duty={duty}
    sessionRevision={sessionRevision} sessionExpiryWarning={sessionExpiryWarning} onLogout={onLogout} onRefresh={onRefresh}
    onSessionLost={onSessionLost ? reportSessionLost : undefined} />;
}
