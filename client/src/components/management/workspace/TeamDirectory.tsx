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
  | { readonly kind: "stale" }
  | { readonly kind: "missing" }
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

type LoadError =
  | { readonly kind: "conflict" }
  | { readonly kind: "stale" }
  | { readonly kind: "invalid" }
  | { readonly kind: "status"; readonly status: number };

type ActionError =
  | { readonly kind: "revision" }
  | { readonly kind: "conflict" }
  | { readonly kind: "invalid" }
  | { readonly kind: "missing" }
  | { readonly kind: "unknownOutcome" }
  | { readonly kind: "status"; readonly status: number };

type Notice = "deleted" | "restored" | "expired";

interface FocusIntent {
  readonly kind: "counterpart";
  readonly action: DirectoryAction;
  readonly id: string;
}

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

async function readConflictCode(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    if (text.trim() === "") return null;
    const payload: unknown = JSON.parse(text);
    if (!isRecord(payload)) return null;
    if (typeof payload.code === "string") return payload.code;
    if (typeof payload.error === "string") return payload.error;
    return null;
  } catch {
    return null;
  }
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

    // The endpoint is opt-in on the server; only a GET 404 means the feature is
    // disabled. A POST 404 means the target device is missing.
    if (response.status === 404) {
      return request.method === "GET" ? { kind: "disabled" } : { kind: "missing" };
    }
    if (response.status === 401) return { kind: "unauthenticated" };
    if (response.status === 403) return { kind: "forbidden" };
    if (response.status === 409) {
      const code = await readConflictCode(response);
      return code === "stale-session" || code === "stale-scope"
        ? { kind: "stale" }
        : { kind: "conflict" };
    }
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

function describeStatus(status: number, ko: boolean): string {
  if (status === 0) {
    return ko
      ? "서버에 연결하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요."
      : "Could not reach the server. Check your network connection and try again.";
  }
  if (status === 400) {
    return ko ? "요청 형식이 올바르지 않습니다." : "The request was not valid.";
  }
  if (status === 503) {
    return ko
      ? "팀 디렉터리 서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요."
      : "The team directory service is temporarily unavailable. Try again shortly.";
  }
  return ko
    ? `팀 디렉터리 요청을 처리하지 못했습니다. (HTTP ${status})`
    : `The team directory request failed. (HTTP ${status})`;
}

function describeLoadError(error: LoadError | null, ko: boolean): string {
  if (error === null) {
    return ko ? "팀 디렉터리를 불러오지 못했습니다." : "Could not load the team directory.";
  }
  if (error.kind === "status") return describeStatus(error.status, ko);
  if (error.kind === "conflict") {
    return ko
      ? "다른 변경이 먼저 반영되었습니다. 목록을 다시 불러온 뒤 시도해 주세요."
      : "Another change was applied first. Reload the list and try again.";
  }
  if (error.kind === "stale") {
    return ko
      ? "세션 또는 범위 정보가 변경되었습니다. 최신 목록을 확인하려면 다시 시도해 주세요."
      : "Your session or scope changed. Try again to load the latest list.";
  }
  return ko
    ? "팀 디렉터리 응답 형식이 올바르지 않습니다."
    : "The team directory response was not in the expected format.";
}

function describeActionError(error: ActionError, ko: boolean): string {
  switch (error.kind) {
    case "revision":
      return ko
        ? "세션 정보를 확인할 수 없습니다. 다시 로그인한 뒤 시도해 주세요."
        : "Your session could not be verified. Sign in again and try again.";
    case "conflict":
      return ko
        ? "다른 변경이 먼저 반영되었습니다. 최신 목록을 다시 불러온 뒤 다시 시도해 주세요."
        : "Another change was applied first. The list was refreshed; review it and try again.";
    case "invalid":
      return ko
        ? "응답을 확인할 수 없습니다. 목록을 새로고침해 최신 상태를 확인해 주세요."
        : "The response could not be verified. The list was refreshed; review the latest state.";
    case "missing":
      return ko
        ? "디렉터리에서 기기를 찾을 수 없습니다. 목록을 다시 불러왔습니다."
        : "The device could not be found in the directory. The list was refreshed.";
    case "unknownOutcome":
      return ko
        ? "연결이 끊겨 변경 결과를 확인할 수 없습니다. 목록을 다시 불러오는 중이니 최신 상태를 확인한 뒤 다시 시도해 주세요."
        : "The connection was lost before the change was confirmed, so the outcome is unknown. The list is being refreshed; check the latest state before trying again.";
    case "status":
      return describeStatus(error.status, ko);
  }
}

function describeNotice(notice: Notice, ko: boolean): string {
  if (notice === "deleted") {
    return ko
      ? "디렉터리 항목을 삭제했습니다. 기기와 등록 정보는 유지되며, 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다."
      : "Directory item deleted. The device and its registration are kept, and restoring it will not automatically restore team access.";
  }
  if (notice === "restored") {
    return ko
      ? "디렉터리 항목을 복원했습니다. 팀 접근 권한은 자동으로 복원되지 않으므로 필요하면 팀북에서 다시 공유해 주세요."
      : "Directory item restored. Team access is not restored automatically, so share it again from Team Book if needed.";
  }
  return ko
    ? "복구 기한이 지난 항목은 목록에서 제외했습니다."
    : "Items past their recovery deadline were removed from the list.";
}

function formatEpoch(value: number, formatter: Intl.DateTimeFormat, ko: boolean): string {
  const date = new Date(value);
  if (!Number.isFinite(value) || Number.isNaN(date.getTime())) {
    return ko ? "시각 정보 없음" : "Time unavailable";
  }
  return formatter.format(date);
}

function epochToIso(value: number): string | undefined {
  const date = new Date(value);
  return Number.isFinite(value) && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

export function TeamDirectory({
  session,
  sessionRevision,
  ko = true,
  onSessionLost,
}: {
  session: ManagementSession;
  sessionRevision?: string;
  ko?: boolean;
  onSessionLost?: () => void;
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
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [focusIntent, setFocusIntent] = useState<FocusIntent | null>(null);

  const loadAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const loadTokenRef = useRef(0);
  const actionTokenRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const scopeIdentityRef = useRef<string>("");
  const pendingRef = useRef<PendingAction | null>(null);
  const onSessionLostRef = useRef(onSessionLost);
  onSessionLostRef.current = onSessionLost;
  pendingRef.current = pending;

  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const buttonCallbacks = useRef(new Map<string, (element: HTMLButtonElement | null) => void>());
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    [ko],
  );

  const buttonRef = (key: string) => {
    let callback = buttonCallbacks.current.get(key);
    if (callback === undefined) {
      callback = (element: HTMLButtonElement | null) => {
        if (element !== null) buttonRefs.current.set(key, element);
        else buttonRefs.current.delete(key);
      };
      buttonCallbacks.current.set(key, callback);
    }
    return callback;
  };

  const requestReload = (preserveFeedback: boolean) => {
    if (!preserveFeedback) {
      setActionError(null);
      setNotice(null);
    }
    setRefreshKey(key => key + 1);
  };

  useEffect(() => {
    // Any scope, login or permission change invalidates all in-flight work and
    // immediately hides data from the previous context.
    const scopeIdentity = [
      isAdmin,
      organizationId,
      principalId,
      principalRole,
      scopeRevision,
      sessionRevision ?? "",
    ].join("|");
    const scopeChanged = scopeIdentityRef.current !== scopeIdentity;
    scopeIdentityRef.current = scopeIdentity;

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
    if (scopeChanged) {
      setFocusIntent(null);
      setActionError(null);
      setNotice(null);
    }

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
          setNow(Date.now());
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
          onSessionLostRef.current?.();
          return;
        case "conflict":
          setItems([]);
          setAudit([]);
          setLoadError({ kind: "conflict" });
          setPhase("error");
          return;
        case "stale":
          actionTokenRef.current += 1;
          actionAbortRef.current?.abort();
          actionAbortRef.current = null;
          actionInFlightRef.current = false;
          setItems([]);
          setAudit([]);
          setPending(null);
          setBusy(false);
          setLoadError({ kind: "stale" });
          setActionError(null);
          setNotice(null);
          setPhase("error");
          onSessionLostRef.current?.();
          return;
        case "missing":
          setItems([]);
          setAudit([]);
          setLoadError({ kind: "status", status: 404 });
          setPhase("error");
          return;
        case "invalid":
          setItems([]);
          setAudit([]);
          setLoadError({ kind: "invalid" });
          setPhase("error");
          return;
        case "error":
          setItems([]);
          setAudit([]);
          setLoadError({ kind: "status", status: result.status });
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

  useEffect(() => {
    // Drop deleted items as their recovery deadline passes. Schedule a single
    // timeout for the nearest future deadline instead of polling.
    if (phase !== "ready") return;
    let earliest: number | null = null;
    for (const item of items) {
      if (!item.deleted || item.recoverUntil === null) continue;
      if (item.recoverUntil <= now) continue;
      if (earliest === null || item.recoverUntil < earliest) earliest = item.recoverUntil;
    }
    if (earliest === null) return;
    const deadline = earliest;
    const MAX_TIMEOUT = 2_147_483_647;
    const delay = Math.min(Math.max(deadline - now, 0), MAX_TIMEOUT);
    const timer = window.setTimeout(() => {
      const current = Math.max(Date.now(), deadline);
      setNow(current);
      if (actionInFlightRef.current) return;
      const activePending = pendingRef.current;
      const pendingExpired =
        activePending !== null &&
        activePending.item.deleted &&
        activePending.item.recoverUntil !== null &&
        activePending.item.recoverUntil <= current;
      if (activePending === null || pendingExpired) {
        // A safe GET refresh keeps the server scope in sync after expiry.
        requestReload(false);
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [items, now, phase]);

  useEffect(() => {
    if (pending === null || actionInFlightRef.current) return;
    const deadline = pending.item.recoverUntil;
    if (!pending.item.deleted || deadline === null || deadline > now) return;
    setPending(null);
    setFocusIntent({ kind: "counterpart", action: pending.action, id: pending.item.id });
    const original = buttonRefs.current.get(`${pending.action}:${pending.item.id}`);
    if (original !== undefined) original.focus();
    else headingRef.current?.focus();
  }, [now, pending]);

  useEffect(() => {
    if (pending === null || actionInFlightRef.current) return;
    cancelButtonRef.current?.focus();
  }, [pending]);

  useEffect(() => {
    if (focusIntent === null) return;
    if (phase === "loading") return;
    if (phase !== "ready") {
      setFocusIntent(null);
      headingRef.current?.focus();
      return;
    }
    if (pending !== null || busy) return;
    const counterpart: DirectoryAction = focusIntent.action === "delete" ? "restore" : "delete";
    const target =
      buttonRefs.current.get(`${counterpart}:${focusIntent.id}`) ??
      buttonRefs.current.get(`${focusIntent.action}:${focusIntent.id}`) ??
      headingRef.current;
    target?.focus();
    setFocusIntent(null);
  }, [focusIntent, phase, pending, busy, items]);

  const activeItems = useMemo(() => items.filter(item => !item.deleted), [items]);
  const deletedItems = useMemo(
    () => items.filter(item => item.deleted && (item.recoverUntil === null || item.recoverUntil > now)),
    [items, now],
  );

  const beginAction = (action: DirectoryAction, item: DirectoryItem) => {
    if (actionInFlightRef.current || phase !== "ready") return;
    setActionError(null);
    setNotice(null);
    setPending({ action, item, sessionRevision: validRevision });
  };

  const cancelPending = () => {
    if (actionInFlightRef.current) return;
    const current = pending;
    setPending(null);
    setActionError(null);
    if (current !== null) {
      const original = buttonRefs.current.get(`${current.action}:${current.item.id}`);
      if (original !== undefined) original.focus();
      else headingRef.current?.focus();
    }
  };

  useEffect(() => {
    if (pending === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (actionInFlightRef.current) return;
      event.preventDefault();
      cancelPending();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending]);

  const confirmPending = () => {
    if (pending === null || actionInFlightRef.current || phase !== "ready") return;

    const { action, item } = pending;
    const clickNow = Date.now();
    if (item.deleted && item.recoverUntil !== null && item.recoverUntil <= clickNow) {
      // The recovery deadline passed while the confirmation was open. Never
      // send a stale mutation: drop the item and reload safely via GET.
      setNow(clickNow);
      setPending(null);
      setActionError(null);
      setNotice("expired");
      setFocusIntent({ kind: "counterpart", action, id: item.id });
      setItems([]);
      setAudit([]);
      setPhase("loading");
      requestReload(true);
      return;
    }

    if (!validSessionRevision(pending.sessionRevision)) {
      setPending(null);
      setActionError({ kind: "revision" });
      const original = buttonRefs.current.get(`${action}:${item.id}`);
      if (original !== undefined) original.focus();
      else headingRef.current?.focus();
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
        setNow(Date.now());
        setPending(null);
        setBusy(false);
        setPhase("ready");
        setNotice(action === "delete" ? "deleted" : "restored");
        setFocusIntent({ kind: "counterpart", action, id: item.id });
        return;
      }

      if (result.kind === "stale") {
        actionInFlightRef.current = false;
        loadTokenRef.current += 1;
        loadAbortRef.current?.abort();
        loadAbortRef.current = null;
        setItems([]);
        setAudit([]);
        setPending(null);
        setBusy(false);
        setLoadError({ kind: "stale" });
        setActionError(null);
        setNotice(null);
        setFocusIntent({ kind: "counterpart", action, id: item.id });
        setPhase("error");
        onSessionLostRef.current?.();
        return;
      }

      if (result.kind === "unauthenticated" || result.kind === "forbidden") {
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
        setFocusIntent({ kind: "counterpart", action, id: item.id });
        setPhase(result.kind);
        onSessionLostRef.current?.();
        return;
      }

      if (result.kind === "disabled") {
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
        setFocusIntent(null);
        setPhase("disabled");
        return;
      }

      actionInFlightRef.current = false;
      let error: ActionError;
      if (result.kind === "error") {
        error =
          result.status === 0
            ? { kind: "unknownOutcome" }
            : { kind: "status", status: result.status };
      } else if (result.kind === "missing") {
        error = { kind: "missing" };
      } else if (result.kind === "invalid") {
        error = { kind: "invalid" };
      } else {
        error = { kind: "conflict" };
      }
      setPending(null);
      setBusy(false);
      setLoadError(null);
      setNotice(null);
      setActionError(error);
      // Clear stale payload and controls immediately, then reload via GET.
      setItems([]);
      setAudit([]);
      setPhase("loading");
      setFocusIntent({ kind: "counterpart", action, id: item.id });
      requestReload(true);
    })();
  };

  const groups = [
    {
      key: "active",
      title: ko ? "활성 항목" : "Active items",
      empty: ko ? "활성 디렉터리 항목이 없습니다." : "No active directory items.",
      rows: activeItems,
    },
    {
      key: "deleted",
      title: ko ? "최근 삭제된 항목" : "Recently deleted items",
      empty: ko ? "최근 삭제된 디렉터리 항목이 없습니다." : "No recently deleted directory items.",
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
        <p className="team-directory__eyebrow">
          {ko ? "조직 워크스페이스" : "Organization workspace"}
        </p>
        <h2
          id="team-directory-title"
          className="team-directory__title"
          ref={headingRef}
          tabIndex={-1}
        >
          {ko ? "팀 디렉터리" : "Team directory"}
        </h2>
        <p className="team-directory__description">
          {ko
            ? "현재 바인딩된 기기의 디렉터리 항목을 관리합니다. 항목을 삭제해도 등록 정보와 기기는 삭제되지 않으며, 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다."
            : "Manage directory items for currently bound devices. Deleting an item does not delete the device or its registration, and restoring it does not automatically restore team access."}
        </p>
      </header>

      {phase === "loading" ? (
        <p className="team-directory__state" role="status">
          {ko ? "팀 디렉터리를 불러오는 중입니다…" : "Loading the team directory…"}
        </p>
      ) : null}

      {phase === "disabled" ? (
        <p className="team-directory__state" role="status">
          {ko
            ? "팀 디렉터리 기능이 비활성화되어 있습니다."
            : "The team directory feature is disabled."}
        </p>
      ) : null}

      {phase === "unauthenticated" ? (
        <div className="team-directory__state-panel" role="alert">
          <div className="team-directory__state-copy">
            <p className="team-directory__state team-directory__state--denied">
              {ko
                ? "로그인 정보가 만료되었습니다. 다시 로그인한 뒤 이용해 주세요."
                : "Your sign-in has expired. Sign in again to continue."}
            </p>
          </div>
          {isAdmin ? (
            <button
              type="button"
              className="team-directory__button team-directory__button--secondary"
              onClick={() => requestReload(false)}
            >
              {ko ? "다시 시도" : "Try again"}
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "forbidden" ? (
        <div className="team-directory__state-panel" role="alert">
          <div className="team-directory__state-copy">
            <p className="team-directory__state team-directory__state--denied">
              {ko
                ? "관리자만 팀 디렉터리를 관리할 수 있습니다."
                : "Only administrators can manage the team directory."}
            </p>
          </div>
          {isAdmin ? (
            <button
              type="button"
              className="team-directory__button team-directory__button--secondary"
              onClick={() => requestReload(false)}
            >
              {ko ? "다시 시도" : "Try again"}
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "error" ? (
        <div className="team-directory__state-panel" role="alert">
          <div className="team-directory__state-copy">
            <p>{describeLoadError(loadError, ko)}</p>
            {actionError !== null ? <p>{describeActionError(actionError, ko)}</p> : null}
          </div>
          <button
            type="button"
            className="team-directory__button team-directory__button--secondary"
            onClick={() => requestReload(false)}
          >
            {ko ? "다시 시도" : "Try again"}
          </button>
        </div>
      ) : null}

      {phase === "ready" ? (
        <>
          <p className="team-directory__summary">
            {ko ? (
              <>
                활성 <strong>{activeItems.length}</strong>개 · 최근 삭제{" "}
                <strong>{deletedItems.length}</strong>개
              </>
            ) : (
              <>
                <strong>{activeItems.length}</strong> active · <strong>{deletedItems.length}</strong>{" "}
                recently deleted
              </>
            )}
          </p>

          {actionError !== null ? (
            <div className="team-directory__banner team-directory__banner--error" role="alert">
              <span>{describeActionError(actionError, ko)}</span>
              <button
                type="button"
                className="team-directory__button team-directory__button--secondary team-directory__button--small"
                onClick={() => requestReload(false)}
                disabled={busy}
              >
                {ko ? "새로고침" : "Refresh"}
              </button>
            </div>
          ) : null}

          {notice !== null ? (
            <p className="team-directory__banner team-directory__banner--notice" role="status">
              {describeNotice(notice, ko)}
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
                  {group.rows.map(item => {
                    const itemAction: DirectoryAction = item.deleted ? "restore" : "delete";
                    const actionKey = `${itemAction}:${item.id}`;
                    return (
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
                              {item.deleted
                                ? (ko ? "최근 삭제됨" : "Recently deleted")
                                : (ko ? "활성" : "Active")}
                            </span>
                          </div>
                          <dl className="team-directory__meta">
                            <div className="team-directory__meta-item">
                              <dt>{ko ? "사이트" : "Site"}</dt>
                              <dd>{item.site}</dd>
                            </div>
                            <div className="team-directory__meta-item">
                              <dt>{ko ? "세대" : "Generation"}</dt>
                              <dd>{item.generation}</dd>
                            </div>
                            {item.deleted ? (
                              <div className="team-directory__meta-item team-directory__meta-item--deadline">
                                <dt>{ko ? "복구 기한" : "Recovery deadline"}</dt>
                                <dd>
                                  {item.recoverUntil === null ? (
                                    ko ? "복구 기한 없음" : "No recovery deadline"
                                  ) : (
                                    <time dateTime={epochToIso(item.recoverUntil)}>
                                      {formatEpoch(item.recoverUntil, dateFormatter, ko)}
                                    </time>
                                  )}
                                </dd>
                              </div>
                            ) : null}
                          </dl>
                        </div>

                        <div className="team-directory__row-action">
                          <button
                            ref={buttonRef(actionKey)}
                            type="button"
                            data-testid={`directory-${itemAction}-${item.id}`}
                            className={
                              item.deleted
                                ? "team-directory__button team-directory__button--primary"
                                : "team-directory__button team-directory__button--danger-quiet"
                            }
                            onClick={() => beginAction(itemAction, item)}
                            disabled={busy}
                          >
                            {item.deleted
                              ? (ko ? "복원" : "Restore")
                              : (ko ? "삭제" : "Delete")}
                          </button>
                        </div>

                        {pending !== null &&
                        pending.item.id === item.id &&
                        pending.action === itemAction ? (
                          <div
                            className="team-directory__confirm"
                            role="group"
                            aria-label={
                              pending.action === "delete"
                                ? (ko ? "삭제 확인" : "Confirm deletion")
                                : (ko ? "복원 확인" : "Confirm restore")
                            }
                          >
                            <p className="team-directory__confirm-message">
                              <code className="team-directory__confirm-id">{pending.item.id}</code>
                              {pending.action === "delete"
                                ? (ko
                                  ? " 항목을 디렉터리에서 삭제할까요? 팀 공유는 해제되며 등록 정보와 기기는 삭제되지 않습니다. 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다."
                                  : " Delete this item from the directory? Team sharing is removed, but the device and its registration are kept. Restoring it will not automatically restore team access.")
                                : (ko
                                  ? " 항목을 복원할까요? 복원해도 팀 접근 권한은 자동으로 복원되지 않습니다. 필요하면 팀북에서 다시 공유해야 합니다."
                                  : " Restore this item? Restoring it does not automatically restore team access; share it again from Team Book if needed.")}
                            </p>
                            <div className="team-directory__confirm-actions">
                              <button
                                ref={cancelButtonRef}
                                type="button"
                                className="team-directory__button team-directory__button--ghost"
                                onClick={cancelPending}
                                disabled={busy}
                              >
                                {ko ? "취소" : "Cancel"}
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
                                  ? (ko ? "처리 중…" : "Working…")
                                  : pending.action === "delete"
                                    ? (ko ? "삭제 확인" : "Confirm delete")
                                    : (ko ? "복원 확인" : "Confirm restore")}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}

          <section className="team-directory__history" aria-labelledby="team-directory-history-title">
            <div className="team-directory__group-head">
              <h3 id="team-directory-history-title" className="team-directory__group-title">
                {ko ? "변경 이력" : "Change history"}
              </h3>
              <span className="team-directory__count">{audit.length}</span>
            </div>

            {audit.length === 0 ? (
              <p className="team-directory__empty">
                {ko ? "아직 기록된 변경 이력이 없습니다." : "No changes recorded yet."}
              </p>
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
                      {entry.action === "delete"
                        ? (ko ? "삭제" : "Deleted")
                        : (ko ? "복원" : "Restored")}
                    </span>
                    <code className="team-directory__audit-id">{entry.id}</code>
                    <time className="team-directory__audit-time" dateTime={epochToIso(entry.at)}>
                      {formatEpoch(entry.at, dateFormatter, ko)}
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
