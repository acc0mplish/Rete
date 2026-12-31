import { useEffect, useMemo, useRef, useState } from "react";
import type { ManagementSession } from "../contracts.ts";
import { SESSION_REVISION_HEADER, validSessionRevision } from "../../../../management/sessionIdentity.ts";
import "./teamDirectory.css";

const TEAM_DIRECTORY_PATH = "/api/management/team-directory";

type DirectoryAction = "delete" | "restore";

interface DirectoryItem {
  readonly id: string;
  readonly site: string;
  readonly generation: number;
  readonly version: string;
  readonly deleted: boolean;
  readonly recoverUntil: number | null;
}

interface DirectoryAuditRow {
  readonly id: string;
  readonly action: DirectoryAction;
  readonly at: number;
}

interface DirectoryPayload {
  readonly items: readonly DirectoryItem[];
  readonly audit: readonly DirectoryAuditRow[];
}

interface DirectoryRequest {
  readonly method: "GET" | "POST";
  readonly scopeRevision: string;
  readonly sessionRevision?: string;
  readonly signal: AbortSignal;
  readonly body?: {
    readonly action: DirectoryAction;
    readonly id: string;
    readonly version: string;
  };
}

type DirectoryResult =
  | { readonly kind: "ok"; readonly data: DirectoryPayload }
  | { readonly kind: "disabled" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "conflict" }
  | { readonly kind: "invalid" }
  | { readonly kind: "error"; readonly status: number };

type DirectoryPhase =
  | "loading"
  | "ready"
  | "disabled"
  | "unauthenticated"
  | "forbidden"
  | "error";

interface PendingAction {
  readonly action: DirectoryAction;
  readonly item: DirectoryItem;
  readonly sessionRevision: string | null;
}

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseDirectoryPayload(value: unknown): DirectoryPayload | null {
  if (!isRecord(value) || !Array.isArray(value.items) || !Array.isArray(value.audit)) {
    return null;
  }

  const items: DirectoryItem[] = [];
  for (const raw of value.items) {
    if (!isRecord(raw)) return null;
    const { id, site, generation, version, deleted, recoverUntil } = raw;
    const validRecovery =
      recoverUntil === null ||
      (typeof recoverUntil === "number" && Number.isFinite(recoverUntil));
    if (
      typeof id !== "string" ||
      typeof site !== "string" ||
      typeof generation !== "number" ||
      !Number.isFinite(generation) ||
      typeof version !== "string" ||
      typeof deleted !== "boolean" ||
      !validRecovery
    ) {
      return null;
    }
    items.push({
      id,
      site,
      generation,
      version,
      deleted,
      recoverUntil: recoverUntil as number | null,
    });
  }

  const audit: DirectoryAuditRow[] = [];
  for (const raw of value.audit) {
    if (!isRecord(raw)) return null;
    const { id, action, at } = raw;
    if (
      typeof id !== "string" ||
      (action !== "delete" && action !== "restore") ||
      typeof at !== "number" ||
      !Number.isFinite(at)
    ) {
      return null;
    }
    audit.push({ id, action, at });
  }

  return { items, audit };
}

async function requestDirectory(request: DirectoryRequest): Promise<DirectoryResult> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Rete-Scope-Revision": request.scopeRevision,
  };
  const init: RequestInit = {
    method: request.method,
    headers,
    credentials: "same-origin",
    signal: request.signal,
  };

  if (request.body !== undefined) {
    if (validSessionRevision(request.sessionRevision)) {
      headers[SESSION_REVISION_HEADER] = request.sessionRevision;
    }
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(request.body);
  }

  try {
    const response = await fetch(TEAM_DIRECTORY_PATH, init);

    // The endpoint is opt-in on the server; 404 means the feature is disabled.
    if (response.status === 404) return { kind: "disabled" };
    if (response.status === 401) return { kind: "unauthenticated" };
    if (response.status === 403) return { kind: "forbidden" };
    if (response.status === 409) return { kind: "conflict" };
    if (!response.ok) return { kind: "error", status: response.status };

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { kind: "invalid" };
    }
    const parsed = parseDirectoryPayload(payload);
    return parsed === null ? { kind: "invalid" } : { kind: "ok", data: parsed };
  } catch {
    return { kind: "error", status: 0 };
  }
}

function describeStatus(status: number): string {
  if (status === 0) {
    return "서버에 연결하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.";
  }
  if (status === 400) return "요청 형식이 올바르지 않습니다.";
  if (status === 503) {
    return "팀 디렉터리 서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.";
  }
  return `팀 디렉터리 요청을 처리하지 못했습니다. (HTTP ${status})`;
}

function formatEpoch(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(value) || Number.isNaN(date.getTime())) return "시각 정보 없음";
  return DATE_TIME_FORMATTER.format(date);
}

function epochToIso(value: number): string | undefined {
  const date = new Date(value);
  return Number.isFinite(value) && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

export function TeamDirectory({
  session,
  sessionRevision,
}: {
  session: ManagementSession;
  sessionRevision?: string;
}) {
  const isAdmin = session.permissions.organization === true;
  const scopeRevision = session.scopeRevision;
  const organizationId = session.organization.id;
  const principalId = session.principal.id;
  const principalRole = session.principal.role;
  const validRevision = validSessionRevision(sessionRevision) ? sessionRevision : null;

  const [refreshKey, setRefreshKey] = useState(0);
  const [phase, setPhase] = useState<DirectoryPhase>(isAdmin ? "loading" : "forbidden");
  const [items, setItems] = useState<readonly DirectoryItem[]>([]);
  const [audit, setAudit] = useState<readonly DirectoryAuditRow[]>([]);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const loadTokenRef = useRef(0);
  const actionTokenRef = useRef(0);
  const actionInFlightRef = useRef(false);

  useEffect(() => {
    // Any scope, login or permission change invalidates all in-flight work and
    // immediately hides data from the previous context.
    loadTokenRef.current += 1;
    actionTokenRef.current += 1;
    loadAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    loadAbortRef.current = null;
    actionAbortRef.current = null;
    actionInFlightRef.current = false;

    setItems([]);
    setAudit([]);
    setPending(null);
    setBusy(false);
    setLoadError(null);
    setActionError(null);
    setNotice(null);

    if (!isAdmin) {
      setPhase("forbidden");
      return;
    }

    const controller = new AbortController();
    loadAbortRef.current = controller;
    const token = ++loadTokenRef.current;
    setPhase("loading");

    void (async () => {
      const result = await requestDirectory({
        method: "GET",
        scopeRevision,
        signal: controller.signal,
      });

      if (controller.signal.aborted || token !== loadTokenRef.current) return;
      if (loadAbortRef.current === controller) loadAbortRef.current = null;

      switch (result.kind) {
        case "ok":
          setItems(result.data.items);
          setAudit(result.data.audit);
          setPhase("ready");
          return;
        case "disabled":
          setItems([]);
          setAudit([]);
          setPhase("disabled");
          return;
        case "unauthenticated":
        case "forbidden":
          // A denial invalidates anything else that might still be in flight.
          actionTokenRef.current += 1;
          actionAbortRef.current?.abort();
          actionAbortRef.current = null;
          actionInFlightRef.current = false;
          setItems([]);
          setAudit([]);
          setPending(null);
          setBusy(false);
          setPhase(result.kind);
          return;
        case "conflict":
          setItems([]);
          setAudit([]);
          setLoadError("다른 변경이 먼저 반영되었습니다. 목록을 다시 불러온 뒤 시도해 주세요.");
          setPhase("error");
          return;
        case "invalid":
          setItems([]);
          setAudit([]);
          setLoadError("팀 디렉터리 응답 형식이 올바르지 않습니다.");
          setPhase("error");
          return;
        case "error":
          setItems([]);
          setAudit([]);
          setLoadError(describeStatus(result.status));
          setPhase("error");
          return;
      }
    })();

    return () => {
      controller.abort();
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
      loadTokenRef.current += 1;
      actionTokenRef.current += 1;
      actionAbortRef.current?.abort();
      actionAbortRef.current = null;
      actionInFlightRef.current = false;
    };
  }, [isAdmin, organizationId, principalId, principalRole, refreshKey, scopeRevision, sessionRevision]);

  const activeItems = useMemo(() => items.filter(item => !item.deleted), [items]);
  const deletedItems = useMemo(() => items.filter(item => item.deleted), [items]);

  const beginAction = (action: DirectoryAction, item: DirectoryItem) => {
    if (actionInFlightRef.current || phase !== "ready") return;
    setActionError(null);
    setNotice(null);
    setPending({ action, item, sessionRevision: validRevision });
  };

  const cancelPending = () => {
    if (actionInFlightRef.current) return;
    setPending(null);
    setActionError(null);
  };

  const confirmPending = () => {
    if (pending === null || actionInFlightRef.current || phase !== "ready") return;

    const { action, item } = pending;
    if (!validSessionRevision(pending.sessionRevision)) {
      setPending(null);
      setActionError("세션 정보를 확인할 수 없습니다. 다시 로그인한 뒤 시도해 주세요.");
      return;
    }
    const actionSessionRevision = pending.sessionRevision;
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    const token = ++actionTokenRef.current;
    actionInFlightRef.current = true;
    setBusy(true);
    setActionError(null);
    setNotice(null);

    void (async () => {
      const result = await requestDirectory({
        method: "POST",
        scopeRevision,
        sessionRevision: actionSessionRevision,
        signal: controller.signal,
        body: { action, id: item.id, version: item.version },
      });

      if (controller.signal.aborted || token !== actionTokenRef.current) return;
      if (actionAbortRef.current === controller) actionAbortRef.current = null;

      if (result.kind === "ok") {
        actionInFlightRef.current = false;
        setItems(result.data.items);
        setAudit(result.data.audit);
        setPending(null);
        setBusy(false);
        setPhase("ready");
        setNotice(
          action === "delete"
            ? "디렉터리 항목을 삭제했습니다. 기기와 등록 정보는 유지되며, 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다."
            : "디렉터리 항목을 복원했습니다. 팀 접근 권한은 자동으로 복원되지 않으므로 필요하면 팀북에서 다시 공유해 주세요.",
        );
        return;
      }

      if (
        result.kind === "disabled" ||
        result.kind === "unauthenticated" ||
        result.kind === "forbidden"
      ) {
        actionInFlightRef.current = false;
        loadTokenRef.current += 1;
        loadAbortRef.current?.abort();
        loadAbortRef.current = null;
        setItems([]);
        setAudit([]);
        setPending(null);
        setBusy(false);
        setLoadError(null);
        setActionError(null);
        setNotice(null);
        setPhase(result.kind);
        return;
      }

      actionInFlightRef.current = false;
      setBusy(false);

      if (result.kind === "conflict") {
        setPending(null);
        setActionError("다른 변경이 먼저 반영되었습니다. 최신 목록을 다시 불러온 뒤 다시 시도해 주세요.");
        return;
      }
      if (result.kind === "invalid") {
        setPending(null);
        setActionError("응답을 확인할 수 없습니다. 목록을 새로고침해 최신 상태를 확인해 주세요.");
        return;
      }
      setActionError(describeStatus(result.status));
    })();
  };

  const groups = [
    {
      key: "active",
      title: "활성 항목",
      empty: "활성 디렉터리 항목이 없습니다.",
      rows: activeItems,
    },
    {
      key: "deleted",
      title: "최근 삭제된 항목",
      empty: "최근 삭제된 디렉터리 항목이 없습니다.",
      rows: deletedItems,
    },
  ] as const;

  return (
    <section
      className="team-directory"
      data-testid="team-directory"
      aria-labelledby="team-directory-title"
    >
      <header className="team-directory__header">
        <p className="team-directory__eyebrow">조직 워크스페이스</p>
        <h2 id="team-directory-title" className="team-directory__title">
          팀 디렉터리
        </h2>
        <p className="team-directory__description">
          현재 바인딩된 기기의 디렉터리 항목을 관리합니다. 항목을 삭제해도 등록 정보와 기기는
          삭제되지 않으며, 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다.
        </p>
      </header>

      {phase === "loading" ? (
        <p className="team-directory__state" role="status">
          팀 디렉터리를 불러오는 중입니다…
        </p>
      ) : null}

      {phase === "disabled" ? (
        <p className="team-directory__state" role="status">
          팀 디렉터리 기능이 비활성화되어 있습니다.
        </p>
      ) : null}

      {phase === "unauthenticated" ? (
        <p className="team-directory__state team-directory__state--denied" role="alert">
          로그인 정보가 만료되었습니다. 다시 로그인한 뒤 이용해 주세요.
        </p>
      ) : null}

      {phase === "forbidden" ? (
        <p className="team-directory__state team-directory__state--denied" role="alert">
          관리자만 팀 디렉터리를 관리할 수 있습니다.
        </p>
      ) : null}

      {phase === "error" ? (
        <div className="team-directory__state-panel" role="alert">
          <p>{loadError ?? "팀 디렉터리를 불러오지 못했습니다."}</p>
          <button
            type="button"
            className="team-directory__button team-directory__button--secondary"
            onClick={() => setRefreshKey(key => key + 1)}
          >
            다시 시도
          </button>
        </div>
      ) : null}

      {phase === "ready" ? (
        <>
          <p className="team-directory__summary">
            활성 <strong>{activeItems.length}</strong>개 · 최근 삭제 <strong>{deletedItems.length}</strong>개
          </p>

          {actionError !== null ? (
            <div className="team-directory__banner team-directory__banner--error" role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                className="team-directory__button team-directory__button--secondary team-directory__button--small"
                onClick={() => setRefreshKey(key => key + 1)}
                disabled={busy}
              >
                새로고침
              </button>
            </div>
          ) : null}

          {notice !== null ? (
            <p className="team-directory__banner team-directory__banner--notice" role="status">
              {notice}
            </p>
          ) : null}

          {groups.map(group => (
            <section
              key={group.key}
              className="team-directory__group"
              aria-labelledby={`team-directory-${group.key}-title`}
            >
              <div className="team-directory__group-head">
                <h3 id={`team-directory-${group.key}-title`} className="team-directory__group-title">
                  {group.title}
                </h3>
                <span className="team-directory__count">{group.rows.length}</span>
              </div>

              {group.rows.length === 0 ? (
                <p className="team-directory__empty">{group.empty}</p>
              ) : (
                <ul className="team-directory__list">
                  {group.rows.map(item => (
                    <li
                      key={item.id}
                      className={
                        item.deleted
                          ? "team-directory__row team-directory__row--deleted"
                          : "team-directory__row"
                      }
                    >
                      <div className="team-directory__row-main">
                        <div className="team-directory__row-heading">
                          <code className="team-directory__id" title={item.id}>
                            {item.id}
                          </code>
                          <span
                            className={
                              item.deleted
                                ? "team-directory__badge team-directory__badge--deleted"
                                : "team-directory__badge team-directory__badge--active"
                            }
                          >
                            {item.deleted ? "최근 삭제됨" : "활성"}
                          </span>
                        </div>
                        <dl className="team-directory__meta">
                          <div className="team-directory__meta-item">
                            <dt>사이트</dt>
                            <dd>{item.site}</dd>
                          </div>
                          <div className="team-directory__meta-item">
                            <dt>세대</dt>
                            <dd>{item.generation}</dd>
                          </div>
                          {item.deleted ? (
                            <div className="team-directory__meta-item team-directory__meta-item--deadline">
                              <dt>복구 기한</dt>
                              <dd>
                                {item.recoverUntil === null ? (
                                  "복구 기한 없음"
                                ) : (
                                  <time dateTime={epochToIso(item.recoverUntil)}>
                                    {formatEpoch(item.recoverUntil)}
                                  </time>
                                )}
                              </dd>
                            </div>
                          ) : null}
                        </dl>
                      </div>

                      <div className="team-directory__row-action">
                        <button
                          type="button"
                          data-testid={
                            item.deleted
                              ? `directory-restore-${item.id}`
                              : `directory-delete-${item.id}`
                          }
                          className={
                            item.deleted
                              ? "team-directory__button team-directory__button--primary"
                              : "team-directory__button team-directory__button--danger-quiet"
                          }
                          onClick={() => beginAction(item.deleted ? "restore" : "delete", item)}
                          disabled={busy}
                        >
                          {item.deleted ? "복원" : "삭제"}
                        </button>
                      </div>

                      {pending !== null && pending.item.id === item.id ? (
                        <div
                          className="team-directory__confirm"
                          role="group"
                          aria-label={pending.action === "delete" ? "삭제 확인" : "복원 확인"}
                        >
                          <p className="team-directory__confirm-message">
                            <code className="team-directory__confirm-id">{pending.item.id}</code>
                            {pending.action === "delete"
                              ? " 항목을 디렉터리에서 삭제할까요? 팀 공유는 해제되며 등록 정보와 기기는 삭제되지 않습니다. 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다."
                              : " 항목을 복원할까요? 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다. 필요하면 팀북에서 다시 공유해야 합니다."}
                          </p>
                          <div className="team-directory__confirm-actions">
                            <button
                              type="button"
                              className="team-directory__button team-directory__button--ghost"
                              onClick={cancelPending}
                              disabled={busy}
                            >
                              취소
                            </button>
                            <button
                              type="button"
                              data-testid="directory-confirm"
                              className={
                                pending.action === "delete"
                                  ? "team-directory__button team-directory__button--danger"
                                  : "team-directory__button team-directory__button--primary"
                              }
                              onClick={confirmPending}
                              disabled={busy}
                            >
                              {busy
                                ? "처리 중…"
                                : pending.action === "delete"
                                  ? "삭제 확인"
                                  : "복원 확인"}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}

          <section className="team-directory__history" aria-labelledby="team-directory-history-title">
            <div className="team-directory__group-head">
              <h3 id="team-directory-history-title" className="team-directory__group-title">
                변경 이력
              </h3>
              <span className="team-directory__count">{audit.length}</span>
            </div>

            {audit.length === 0 ? (
              <p className="team-directory__empty">아직 기록된 변경 이력이 없습니다.</p>
            ) : (
              <ol className="team-directory__audit">
                {audit.map((entry, index) => (
                  <li
                    key={`${entry.id}-${entry.action}-${entry.at}-${index}`}
                    className="team-directory__audit-row"
                  >
                    <span
                      className={
                        entry.action === "delete"
                          ? "team-directory__audit-action team-directory__audit-action--delete"
                          : "team-directory__audit-action team-directory__audit-action--restore"
                      }
                    >
                      {entry.action === "delete" ? "삭제" : "복원"}
                    </span>
                    <code className="team-directory__audit-id">{entry.id}</code>
                    <time className="team-directory__audit-time" dateTime={epochToIso(entry.at)}>
                      {formatEpoch(entry.at)}
                    </time>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}
