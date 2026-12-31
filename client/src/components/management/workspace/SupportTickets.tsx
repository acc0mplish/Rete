import { useCallback, useEffect, useId, useRef, useState } from "react";
import { LiveTicketQuality } from "./LiveTicketQuality";
import "./supportTickets.css";

export type SupportTicketSession = {
  readonly scopeRevision: string;
  readonly principal: { readonly id: string };
};

type TicketState = "waiting" | "assigned" | "active" | "cancelled" | "closed" | "expired";
type TicketAction = "claim" | "start" | "handoff" | "close";

type TicketPermissions = {
  readonly allowViewScreen: boolean;
  readonly allowMouseKeyboard: boolean;
  readonly allowFileClipboard: boolean;
  readonly enablePrivacyScreen: boolean;
};

type StaffTicket = {
  readonly id: string;
  readonly topic: string;
  readonly state: TicketState;
  readonly version: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly ownerId: string | null;
  readonly code: string | null;
  readonly codeExpiresAt: number | null;
  readonly permissions: TicketPermissions | null;
  readonly name: string;
  readonly note: string;
};

type StaffReply =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly status: number; readonly code: string };

type Capability = "checking" | "enabled" | "disabled";
type ListState = "idle" | "loading" | "ready" | "error";

const STAFF_ENDPOINT = "/api/management/support-tickets";
const CAPABILITIES_ENDPOINT = "/api/support/capabilities";
const TICKET_STATES: readonly string[] = ["waiting", "assigned", "active", "cancelled", "closed", "expired"];
const ACTIVE_STATES: readonly TicketState[] = ["waiting", "assigned", "active"];

const STATE_LABELS: Readonly<Record<TicketState, string>> = {
  waiting: "대기 중 · waiting",
  assigned: "배정됨 · assigned",
  active: "진행 중 · active",
  cancelled: "취소됨 · cancelled",
  closed: "종료됨 · closed",
  expired: "만료됨 · expired",
};

const TOPIC_LABELS: Readonly<Record<string, string>> = {
  apple: "사과 · apple",
  banana: "바나나 · banana",
  peach: "복숭아 · peach",
  grape: "포도 · grape",
  pineapple: "파인애플 · pineapple",
};

const PERMISSION_ROWS: readonly { readonly key: keyof TicketPermissions; readonly label: string }[] = [
  { key: "allowViewScreen", label: "화면 보기 허용 · view screen" },
  { key: "allowMouseKeyboard", label: "마우스·키보드 허용 · mouse & keyboard" },
  { key: "allowFileClipboard", label: "파일·클립보드 허용 · file & clipboard" },
  { key: "enablePrivacyScreen", label: "개인정보 보호 화면 · privacy screen" },
];

const ACTION_DONE: Readonly<Record<TicketAction, string>> = {
  claim: "티켓을 내 담당으로 배정했습니다. · claimed",
  start: "지원을 시작했습니다. · started",
  handoff: "티켓을 다른 담당자에게 인계했습니다. · handed off",
  close: "티켓을 종료했습니다. · closed",
};

function errorText(status: number, code: string): string {
  if (status === 0 || code === "network") return "서버에 연결하지 못했습니다. 네트워크를 확인하세요. · network error";
  if (status === 400) return "요청이 올바르지 않습니다. 입력값을 확인하세요. · invalid request";
  if (status === 401) return "세션이 만료되었습니다. 다시 로그인하세요. · session expired";
  if (status === 403) return "지원 티켓에 접근할 권한이 없습니다. · forbidden";
  if (status === 404) return "티켓 또는 담당자를 찾을 수 없습니다. · not found";
  if (status === 409) return "티켓 상태가 이미 변경되었습니다. 새로고침 후 다시 시도하세요. · conflict";
  if (status === 429) return "요청이 너무 많습니다. 잠시 후 다시 시도하세요. · rate limited";
  return "요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요. · request failed";
}

function formatTime(value: number): string {
  if (!Number.isFinite(value)) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  try {
    return date.toLocaleString("ko-KR", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  } catch {
    return date.toISOString();
  }
}

function parseTicket(value: unknown): StaffTicket | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  if (typeof raw.topic !== "string") return null;
  if (typeof raw.state !== "string" || !TICKET_STATES.includes(raw.state)) return null;
  if (typeof raw.version !== "number" || !Number.isFinite(raw.version)) return null;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
  if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
  if (raw.ownerId !== null && typeof raw.ownerId !== "string") return null;
  if (raw.code !== null && typeof raw.code !== "string") return null;
  if (raw.codeExpiresAt !== null && typeof raw.codeExpiresAt !== "number") return null;
  const permissions = raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions)
    ? raw.permissions as TicketPermissions
    : null;
  return {
    id: raw.id,
    topic: raw.topic,
    state: raw.state as TicketState,
    version: raw.version,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    ownerId: raw.ownerId,
    code: raw.code,
    codeExpiresAt: raw.codeExpiresAt,
    permissions,
    name: typeof raw.name === "string" ? raw.name : "",
    note: typeof raw.note === "string" ? raw.note : "",
  };
}

export type SupportTicketsProps = {
  readonly session: SupportTicketSession;
  readonly onSessionLost?: () => void;
};

export function SupportTickets({ session, onSessionLost }: SupportTicketsProps) {
  const headingId = useId();
  const [capability, setCapability] = useState<Capability>("checking");
  const [hidden, setHidden] = useState(false);
  const [items, setItems] = useState<readonly StaffTicket[]>([]);
  const [listState, setListState] = useState<ListState>("idle");
  const [listError, setListError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ code: string; text: string } | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [invite, setInvite] = useState<{ agentCode: string; expiresAt: number } | null>(null);
  const [handoffTo, setHandoffTo] = useState<Readonly<Record<string, string>>>({});

  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const pendingRef = useRef<string | null>(null);
  const sessionLostRef = useRef(onSessionLost);

  useEffect(() => {
    sessionLostRef.current = onSessionLost;
  }, [onSessionLost]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pendingRef.current = null;
    };
  }, []);

  // Capability check: fail closed whenever the endpoint is absent or not explicitly enabled.
  useEffect(() => {
    const controller = new AbortController();
    let live = true;
    void (async () => {
      try {
        const response = await fetch(CAPABILITIES_ENDPOINT, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!live) return;
        if (!response.ok) {
          setCapability("disabled");
          return;
        }
        const data: unknown = await response.json().catch(() => null);
        if (!live) return;
        const enabled = Boolean(data && typeof data === "object"
          && (data as { enabled?: unknown }).enabled === true);
        setCapability(enabled ? "enabled" : "disabled");
      } catch {
        if (live) setCapability("disabled");
      }
    })();
    return () => {
      live = false;
      controller.abort();
    };
  }, []);

  const request = useCallback(async (body: Record<string, unknown>): Promise<StaffReply> => {
    try {
      const response = await fetch(STAFF_ENDPOINT, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Rete-Scope-Revision": session.scopeRevision,
        },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (response.status === 200) return { ok: true, data: payload };
      const code = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error
        : "unknown";
      return { ok: false, status: response.status, code };
    } catch {
      return { ok: false, status: 0, code: "network" };
    }
  }, [session.scopeRevision]);

  const loseAccess = useCallback(() => {
    setHidden(true);
    setItems([]);
    setPending(null);
    pendingRef.current = null;
    sessionLostRef.current?.();
  }, []);

  const runList = useCallback(async () => {
    if (pendingRef.current) return;
    const seq = ++seqRef.current;
    pendingRef.current = "list";
    setPending("list");
    setListState("loading");
    setListError(null);
    setActionError(null);
    const reply = await request({ action: "list" });
    if (!aliveRef.current || seq !== seqRef.current) return;
    pendingRef.current = null;
    setPending(null);
    if (!reply.ok) {
      if (reply.status === 401 || reply.status === 403) {
        loseAccess();
        return;
      }
      setListState("error");
      setListError(errorText(reply.status, reply.code));
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { items?: unknown }
      : null;
    if (!envelope || !Array.isArray(envelope.items)) {
      setListState("error");
      setListError("지원 티켓 목록 형식이 올바르지 않습니다. · invalid list response");
      return;
    }
    const parsed: StaffTicket[] = [];
    for (const entry of envelope.items) {
      const ticket = parseTicket(entry);
      if (!ticket) {
        setListState("error");
        setListError("지원 티켓 목록 형식이 올바르지 않습니다. · invalid list response");
        return;
      }
      parsed.push(ticket);
    }
    setItems(parsed);
    setListState("ready");
  }, [loseAccess, request]);

  useEffect(() => {
    if (capability !== "enabled") return;
    void runList();
  }, [capability, runList]);

  async function inviteAgent() {
    if (pendingRef.current) return;
    const seq = ++seqRef.current;
    pendingRef.current = "invite";
    setPending("invite");
    setActionError(null);
    setStatusNote(null);
    const reply = await request({ action: "invite" });
    if (!aliveRef.current || seq !== seqRef.current) return;
    pendingRef.current = null;
    setPending(null);
    if (!reply.ok) {
      if (reply.status === 401 || reply.status === 403) {
        loseAccess();
        return;
      }
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code) });
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { agentCode?: unknown; expiresAt?: unknown }
      : null;
    if (!envelope || typeof envelope.agentCode !== "string" || envelope.agentCode.length === 0
      || typeof envelope.expiresAt !== "number" || !Number.isFinite(envelope.expiresAt)) {
      setActionError({ code: "invalid-response", text: "초대 코드 응답 형식이 올바르지 않습니다. · invalid invite response" });
      return;
    }
    setInvite({ agentCode: envelope.agentCode, expiresAt: envelope.expiresAt });
    setStatusNote("에이전트 초대 코드를 발급했습니다. · invitation issued");
  }

  async function mutate(ticket: StaffTicket, action: TicketAction, extra?: Record<string, unknown>) {
    if (pendingRef.current) return;
    const key = `${action}:${ticket.id}`;
    const seq = ++seqRef.current;
    pendingRef.current = key;
    setPending(key);
    setActionError(null);
    setStatusNote(null);
    const reply = await request({ action, id: ticket.id, version: ticket.version, ...extra });
    if (!aliveRef.current || seq !== seqRef.current) return;
    pendingRef.current = null;
    setPending(null);
    if (!reply.ok) {
      if (reply.status === 401 || reply.status === 403) {
        loseAccess();
        return;
      }
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code) });
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { ticket?: unknown }
      : null;
    const updated = envelope ? parseTicket(envelope.ticket) : null;
    if (!updated || updated.id !== ticket.id) {
      setActionError({ code: "invalid-response", text: "서버 응답 형식이 올바르지 않습니다. 목록을 새로고침하세요. · invalid response" });
      return;
    }
    const saved: StaffTicket = updated;
    setItems(current => current.map(item => (item.id === saved.id ? saved : item)));
    setStatusNote(ACTION_DONE[action]);
    if (action === "handoff") {
      setHandoffTo(current => {
        if (!(ticket.id in current)) return current;
        const next = { ...current };
        delete next[ticket.id];
        return next;
      });
    }
  }

  function handoff(ticket: StaffTicket) {
    if (pendingRef.current) return;
    const to = (handoffTo[ticket.id] ?? "").trim();
    if (!to) {
      setStatusNote(null);
      setActionError({ code: "handoff-target-required", text: "인계 대상 담당자 ID를 입력하세요. · enter a handoff target ID" });
      return;
    }
    void mutate(ticket, "handoff", { to });
  }

  if (capability !== "enabled" || hidden) return null;

  const principalId = session.principal.id;
  const activeItems = items.filter(item => ACTIVE_STATES.includes(item.state));
  const historyItems = items.filter(item => !ACTIVE_STATES.includes(item.state));
  const busy = pending !== null;
  const listBusy = listState === "idle" || listState === "loading";

  const renderRow = (ticket: StaffTicket) => (
    <TicketRow
      key={ticket.id}
      ticket={ticket}
      isOwner={ticket.ownerId !== null && ticket.ownerId === principalId}
      pending={pending}
      handoffTo={handoffTo[ticket.id] ?? ""}
      onHandoffToChange={value => setHandoffTo(current => ({ ...current, [ticket.id]: value }))}
      onClaim={() => { void mutate(ticket, "claim"); }}
      onStart={() => { void mutate(ticket, "start"); }}
      onHandoff={() => handoff(ticket)}
      onClose={() => { void mutate(ticket, "close"); }}
      session={session}
      onQualityDenied={loseAccess}
    />
  );

  return (
    <section className="support-tickets" data-testid="support-tickets" aria-labelledby={headingId} lang="ko">
      <header className="support-tickets__header">
        <div className="support-tickets__intro">
          <h2 id={headingId}>지원 티켓 <span className="support-tickets__en" lang="en">Support tickets</span></h2>
          <p>이 사이트의 고객 지원 요청을 확인하고 배정합니다. 티켓은 실제 원격 기기 제어 권한을 부여하지 않습니다.</p>
        </div>
        <div className="support-tickets__toolbar" role="group" aria-label="지원 티켓 도구">
          <button type="button" className="org-button" data-testid="ticket-invite" disabled={busy}
            aria-label="에이전트 초대 코드 발급" onClick={() => { void inviteAgent(); }}>
            {pending === "invite" ? "초대 코드 발급 중…" : "에이전트 초대 코드 발급"}
          </button>
          <button type="button" className="org-button" data-testid="ticket-refresh" disabled={busy}
            aria-label="지원 티켓 목록 새로고침" onClick={() => { void runList(); }}>
            {pending === "list" ? "새로고침 중…" : "목록 새로고침"}
          </button>
        </div>
      </header>

      {invite && (
        <div className="support-tickets__invite" data-testid="ticket-invite-result">
          <p className="support-tickets__invite-title">
            에이전트 초대 코드 <span className="support-tickets__en" lang="en">Agent invitation code</span>
          </p>
          <output className="support-tickets__agent-code" data-testid="ticket-agent-code">{invite.agentCode}</output>
          <p className="support-tickets__hint">6자리 코드 · {formatTime(invite.expiresAt)}까지 유효</p>
        </div>
      )}

      {actionError && (
        <p className="support-tickets__alert" role="alert" data-testid="ticket-error" data-code={actionError.code}>
          {actionError.text}
        </p>
      )}
      {statusNote && (
        <p className="support-tickets__note" role="status" data-testid="ticket-status">{statusNote}</p>
      )}

      {listState === "error" && (
        <p className="support-tickets__alert" role="alert" data-testid="ticket-list-error">
          {listError ?? "지원 티켓 목록을 불러오지 못했습니다."}{" "}
          <button type="button" className="org-button" data-testid="ticket-retry" disabled={busy}
            onClick={() => { void runList(); }}>다시 불러오기</button>
        </p>
      )}

      {items.length === 0 && listState !== "error" && (
        <p className="support-tickets__empty" role="status">
          {listBusy ? "지원 티켓을 불러오는 중입니다. · loading" : "표시할 지원 티켓이 없습니다. · no tickets"}
        </p>
      )}

      {activeItems.length > 0 && (
        <div className="support-tickets__group">
          <div className="support-tickets__list-head">
            <h3>진행 중 <span className="support-tickets__en" lang="en">Active</span></h3>
            <span className="support-tickets__count">{activeItems.length}건</span>
          </div>
          <ul className="support-tickets__rows" role="list" aria-label="진행 중 지원 티켓">
            {activeItems.map(renderRow)}
          </ul>
        </div>
      )}

      {historyItems.length > 0 && (
        <div className="support-tickets__group">
          <div className="support-tickets__list-head">
            <h3>지난 기록 <span className="support-tickets__en" lang="en">History</span></h3>
            <span className="support-tickets__count">{historyItems.length}건</span>
          </div>
          <ul className="support-tickets__rows" role="list" aria-label="지난 지원 티켓">
            {historyItems.map(renderRow)}
          </ul>
        </div>
      )}
    </section>
  );
}

type TicketRowProps = {
  readonly ticket: StaffTicket;
  readonly isOwner: boolean;
  readonly pending: string | null;
  readonly handoffTo: string;
  readonly onHandoffToChange: (value: string) => void;
  readonly onClaim: () => void;
  readonly onStart: () => void;
  readonly onHandoff: () => void;
  readonly onClose: () => void;
  readonly session: SupportTicketSession;
  readonly onQualityDenied: () => void;
};

function TicketRow({
  ticket, isOwner, pending, handoffTo, onHandoffToChange, onClaim, onStart, onHandoff, onClose,
  session, onQualityDenied,
}: TicketRowProps) {
  const busy = pending !== null;
  const live = ticket.state === "assigned" || ticket.state === "active";
  const canClaim = ticket.state === "waiting" && ticket.ownerId === null;
  const canStart = isOwner && ticket.state === "assigned";
  const canHandoff = isOwner && live;
  const canClose = isOwner && live;
  const hasActions = canClaim || canStart || canHandoff || canClose;
  const ticketLabel = `티켓 ${ticket.id}`;
  const granted = ticket.permissions
    ? PERMISSION_ROWS.filter(row => ticket.permissions?.[row.key] === true)
    : [];
  const working = (action: TicketAction) => pending === `${action}:${ticket.id}`;

  return (
    <li className="support-tickets__row" data-testid={`ticket-row-${ticket.id}`}
      data-state={ticket.state} data-topic={ticket.topic} data-owner={isOwner ? "self" : "other"}>
      <div className="support-tickets__row-head">
        <strong className="support-tickets__topic">{TOPIC_LABELS[ticket.topic] ?? ticket.topic}</strong>
        <span className={`support-tickets__state support-tickets__state--${ticket.state}`}>
          {STATE_LABELS[ticket.state]}
        </span>
        {isOwner && <span className="support-tickets__badge">내 담당 · mine</span>}
      </div>

      <dl className="support-tickets__meta">
        <div><dt>티켓 ID</dt><dd className="support-tickets__mono">{ticket.id}</dd></div>
        <div><dt>버전</dt><dd>{ticket.version}</dd></div>
        <div><dt>생성 시각</dt><dd>{formatTime(ticket.createdAt)}</dd></div>
        <div><dt>만료 시각</dt><dd>{formatTime(ticket.expiresAt)}</dd></div>
      </dl>

      {isOwner ? (
        <div className="support-tickets__details" data-testid={`ticket-owner-details-${ticket.id}`}>
          <dl className="support-tickets__meta">
            <div><dt>고객 이름</dt><dd>{ticket.name.trim() ? ticket.name : "-"}</dd></div>
            <div><dt>고객 메모</dt><dd>{ticket.note.trim() ? ticket.note : "-"}</dd></div>
            <div>
              <dt>지원 코드</dt>
              <dd>
                {ticket.code ? (
                  <>
                    <code className="support-tickets__code">{ticket.code}</code>
                    {ticket.codeExpiresAt !== null && (
                      <span className="support-tickets__hint"> · {formatTime(ticket.codeExpiresAt)}까지 유효</span>
                    )}
                  </>
                ) : "발급된 코드 없음"}
              </dd>
            </div>
          </dl>
          <div className="support-tickets__permissions">
            <p className="support-tickets__permissions-title">
              고객 동의 권한 <span className="support-tickets__en" lang="en">Consented permissions (information only)</span>
            </p>
            {granted.length === 0 ? (
              <p className="support-tickets__permissions-none">허용된 권한 없음 · no permissions granted</p>
            ) : (
              <ul className="support-tickets__permission-list" aria-label="허용된 권한">
                {granted.map(row => <li key={row.key}>{row.label}</li>)}
              </ul>
            )}
            <p className="support-tickets__hint">이 티켓은 원격 기기 제어를 직접 수행하지 않습니다. · no remote control is granted</p>
          </div>
          {ticket.state === "active" && (
            <LiveTicketQuality session={session} ticket={ticket} onDenied={onQualityDenied} />
          )}
        </div>
      ) : (
        <p className="support-tickets__restricted">
          고객 정보·지원 코드·권한은 담당자에게만 표시됩니다.{" "}
          <span className="support-tickets__en" lang="en">Owner only</span>
        </p>
      )}

      {hasActions && (
        <div className="support-tickets__actions" role="group" aria-label={`${ticketLabel} 작업`}>
          {canClaim && (
            <button type="button" className="org-button" data-testid="ticket-claim" disabled={busy}
              aria-label={`${ticketLabel} 담당 배정`} onClick={onClaim}>
              {working("claim") ? "배정 중…" : "담당 배정 · Claim"}
            </button>
          )}
          {canStart && (
            <button type="button" className="org-button" data-testid="ticket-start" disabled={busy}
              aria-label={`${ticketLabel} 지원 시작`} onClick={onStart}>
              {working("start") ? "시작 중…" : "지원 시작 · Start"}
            </button>
          )}
          {canHandoff && (
            <div className="support-tickets__handoff">
              <label className="support-tickets__field">
                인계 대상 담당자 ID
                <input type="text" value={handoffTo} maxLength={200} autoComplete="off" spellCheck={false}
                  data-testid="ticket-to" placeholder="담당자 ID (member ID)" disabled={busy}
                  onChange={event => onHandoffToChange(event.target.value)} />
              </label>
              <button type="button" className="org-button" data-testid="ticket-handoff" disabled={busy}
                aria-label={`${ticketLabel} 다른 담당자에게 인계`} onClick={onHandoff}>
                {working("handoff") ? "인계 중…" : "인계 · Handoff"}
              </button>
            </div>
          )}
          {canClose && (
            <button type="button" className="org-button" data-testid="ticket-close" disabled={busy}
              aria-label={`${ticketLabel} 종료`} onClick={onClose}>
              {working("close") ? "종료 중…" : "티켓 종료 · Close"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
