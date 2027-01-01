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
type TicketFilter = "all" | TicketState;

type LocalizedText = {
  readonly ko: string;
  readonly en: string;
  readonly bilingual: string;
};

const STAFF_ENDPOINT = "/api/management/support-tickets";
const CAPABILITIES_ENDPOINT = "/api/support/capabilities";
const TICKET_STATES: readonly TicketState[] = ["waiting", "assigned", "active", "cancelled", "closed", "expired"];
const ACTIVE_STATES: readonly TicketState[] = ["waiting", "assigned", "active"];

function isExpiredLiveTicket(ticket: StaffTicket, at: number): boolean {
  return ACTIVE_STATES.includes(ticket.state) && ticket.expiresAt <= at;
}

function tr(ko: boolean | undefined, legacy: string, korean: string, english: string): string {
  if (ko === undefined) return legacy;
  return ko ? korean : english;
}

function localized(text: LocalizedText, ko: boolean | undefined): string {
  if (ko === undefined) return text.bilingual;
  return ko ? text.ko : text.en;
}

const STATE_LABELS: Readonly<Record<TicketState, LocalizedText>> = {
  waiting: { ko: "대기 중", en: "Waiting", bilingual: "대기 중 · waiting" },
  assigned: { ko: "배정됨", en: "Assigned", bilingual: "배정됨 · assigned" },
  active: { ko: "진행 중", en: "Active", bilingual: "진행 중 · active" },
  cancelled: { ko: "취소됨", en: "Cancelled", bilingual: "취소됨 · cancelled" },
  closed: { ko: "종료됨", en: "Closed", bilingual: "종료됨 · closed" },
  expired: { ko: "만료됨", en: "Expired", bilingual: "만료됨 · expired" },
};

const TOPIC_LABELS: Readonly<Record<string, LocalizedText>> = {
  apple: { ko: "사과", en: "Apple", bilingual: "사과 · apple" },
  banana: { ko: "바나나", en: "Banana", bilingual: "바나나 · banana" },
  peach: { ko: "복숭아", en: "Peach", bilingual: "복숭아 · peach" },
  grape: { ko: "포도", en: "Grape", bilingual: "포도 · grape" },
  pineapple: { ko: "파인애플", en: "Pineapple", bilingual: "파인애플 · pineapple" },
};

const PERMISSION_ROWS: readonly { readonly key: keyof TicketPermissions; readonly label: LocalizedText }[] = [
  { key: "allowViewScreen", label: { ko: "화면 보기 허용", en: "View screen", bilingual: "화면 보기 허용 · view screen" } },
  { key: "allowMouseKeyboard", label: { ko: "마우스·키보드 허용", en: "Mouse & keyboard", bilingual: "마우스·키보드 허용 · mouse & keyboard" } },
  { key: "allowFileClipboard", label: { ko: "파일·클립보드 허용", en: "File & clipboard", bilingual: "파일·클립보드 허용 · file & clipboard" } },
  { key: "enablePrivacyScreen", label: { ko: "개인정보 보호 화면", en: "Privacy screen", bilingual: "개인정보 보호 화면 · privacy screen" } },
];

const ACTION_DONE: Readonly<Record<TicketAction, LocalizedText>> = {
  claim: { ko: "티켓을 내 담당으로 배정했습니다.", en: "Ticket claimed.", bilingual: "티켓을 내 담당으로 배정했습니다. · claimed" },
  start: { ko: "지원을 시작했습니다.", en: "Support started.", bilingual: "지원을 시작했습니다. · started" },
  handoff: { ko: "티켓을 다른 담당자에게 인계했습니다.", en: "Ticket handed off.", bilingual: "티켓을 다른 담당자에게 인계했습니다. · handed off" },
  close: { ko: "티켓을 종료했습니다.", en: "Ticket closed.", bilingual: "티켓을 종료했습니다. · closed" },
};

const ALL_FILTER: LocalizedText = { ko: "전체", en: "All", bilingual: "전체 · all" };
const FILTERS: readonly TicketFilter[] = ["all", ...TICKET_STATES];

function filterLabel(id: TicketFilter): LocalizedText {
  return id === "all" ? ALL_FILTER : STATE_LABELS[id];
}

const NETWORK_ERROR: LocalizedText = {
  ko: "서버에 연결하지 못했습니다. 네트워크를 확인하세요.",
  en: "Could not reach the server. Check your network.",
  bilingual: "서버에 연결하지 못했습니다. 네트워크를 확인하세요. · network error",
};

const STATUS_ERRORS: Readonly<Partial<Record<number, LocalizedText>>> = {
  400: {
    ko: "요청이 올바르지 않습니다. 입력값을 확인하세요.",
    en: "The request is invalid. Check your input.",
    bilingual: "요청이 올바르지 않습니다. 입력값을 확인하세요. · invalid request",
  },
  401: {
    ko: "세션이 만료되었습니다. 다시 로그인하세요.",
    en: "Your session expired. Sign in again.",
    bilingual: "세션이 만료되었습니다. 다시 로그인하세요. · session expired",
  },
  403: {
    ko: "지원 티켓에 접근할 권한이 없습니다.",
    en: "You do not have permission to access support tickets.",
    bilingual: "지원 티켓에 접근할 권한이 없습니다. · forbidden",
  },
  404: {
    ko: "티켓 또는 담당자를 찾을 수 없습니다.",
    en: "Ticket or assignee not found.",
    bilingual: "티켓 또는 담당자를 찾을 수 없습니다. · not found",
  },
  409: {
    ko: "티켓 상태가 이미 변경되었습니다. 새로고침 후 다시 시도하세요.",
    en: "The ticket state has already changed. Refresh and try again.",
    bilingual: "티켓 상태가 이미 변경되었습니다. 새로고침 후 다시 시도하세요. · conflict",
  },
  429: {
    ko: "요청이 너무 많습니다. 잠시 후 다시 시도하세요.",
    en: "Too many requests. Try again shortly.",
    bilingual: "요청이 너무 많습니다. 잠시 후 다시 시도하세요. · rate limited",
  },
};

const DEFAULT_ERROR: LocalizedText = {
  ko: "요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요.",
  en: "The request could not be completed. Try again shortly.",
  bilingual: "요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요. · request failed",
};

function errorText(status: number, code: string, ko: boolean | undefined): string {
  if (status === 0 || code === "network") return localized(NETWORK_ERROR, ko);
  return localized(STATUS_ERRORS[status] ?? DEFAULT_ERROR, ko);
}

function formatTime(value: number, ko?: boolean): string {
  if (!Number.isFinite(value)) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  try {
    return date.toLocaleString(ko === false ? "en-US" : "ko-KR", {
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
  if (typeof raw.state !== "string" || !(TICKET_STATES as readonly string[]).includes(raw.state)) return null;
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
  readonly ko?: boolean | undefined;
};

export function SupportTickets({ session, onSessionLost, ko }: SupportTicketsProps) {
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
  const [filter, setFilter] = useState<TicketFilter>("all");
  const [now, setNow] = useState(() => Date.now());

  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const mutationActive = useRef(false);
  const deferredList = useRef(false);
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
    seqRef.current += 1;
    deferredList.current = false;
    setHidden(true);
    setItems([]);
    setInvite(null);
    setHandoffTo({});
    setPending(null);
    pendingRef.current = null;
    sessionLostRef.current?.();
  }, []);

  // 403: drop stale rows/invitation and show a localized list error without
  // signalling session loss (avoids remount retry loops).
  const denyAccess = useCallback(() => {
    seqRef.current += 1;
    deferredList.current = false;
    setItems([]);
    setInvite(null);
    setHandoffTo({});
    setStatusNote(null);
    setPending(null);
    pendingRef.current = null;
    setListState("error");
    setListError(errorText(403, "forbidden", ko));
  }, [ko]);

  const loadList = useCallback(async (preserveActionError: boolean) => {
    if (mutationActive.current) { deferredList.current = true; return; }
    const seq = ++seqRef.current;
    pendingRef.current = "list";
    setPending("list");
    setListState("loading");
    setListError(null);
    if (!preserveActionError) setActionError(null);
    const reply = await request({ action: "list" });
    if (!aliveRef.current || seq !== seqRef.current) return;
    pendingRef.current = null;
    setPending(null);
    if (!reply.ok) {
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess();
        return;
      }
      setItems([]);
      setListState("error");
      setListError(errorText(reply.status, reply.code, ko));
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { items?: unknown }
      : null;
    if (!envelope || !Array.isArray(envelope.items)) {
      setItems([]);
      setListState("error");
      setListError(tr(
        ko,
        "지원 티켓 목록 형식이 올바르지 않습니다. · invalid list response",
        "지원 티켓 목록 형식이 올바르지 않습니다.",
        "The support ticket list response is invalid.",
      ));
      return;
    }
    const parsed: StaffTicket[] = [];
    for (const entry of envelope.items) {
      const ticket = parseTicket(entry);
      if (!ticket) {
        setItems([]);
        setListState("error");
        setListError(tr(
          ko,
          "지원 티켓 목록 형식이 올바르지 않습니다. · invalid list response",
          "지원 티켓 목록 형식이 올바르지 않습니다.",
          "The support ticket list response is invalid.",
        ));
        return;
      }
      parsed.push(ticket);
    }
    const loadedAt = Date.now();
    setNow(loadedAt);
    setItems(parsed.filter(ticket => !isExpiredLiveTicket(ticket, loadedAt)));
    setListState("ready");
    setHidden(false);
  }, [denyAccess, ko, loseAccess, request]);

  // Re-render when a support code or active ticket expires so gating stays accurate.
  useEffect(() => {
    let next = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const expiry = item.codeExpiresAt;
      if (expiry !== null && Number.isFinite(expiry) && expiry > now && expiry < next) next = expiry;
      if (ACTIVE_STATES.includes(item.state) && Number.isFinite(item.expiresAt) && item.expiresAt < next) {
        next = item.expiresAt;
      }
    }
    if (!Number.isFinite(next)) return;
    const delay = Math.min(Math.max(next - Date.now(), 0), 2_147_483_647);
    const timer = window.setTimeout(() => {
      const current = Date.now();
      setNow(current);
      if (!items.some(item => isExpiredLiveTicket(item, current))) return;
      setItems([]);
      void loadList(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [items, now, loadList]);

  const runList = useCallback(async () => {
    if (pendingRef.current) return;
    await loadList(false);
  }, [loadList]);

  useEffect(() => {
    if (capability !== "enabled") return;
    void runList();
  }, [capability, runList]);

  // Hide sensitive state when the page is backgrounded; reload from the server
  // on return or focus. Never replay a pending mutation.
  useEffect(() => {
    if (capability !== "enabled" || hidden) return;
    const clearSensitive = () => {
      if (mutationActive.current) { deferredList.current = true; setItems([]); setInvite(null); setHandoffTo({}); return; }
      seqRef.current += 1;
      pendingRef.current = null;
      setItems([]);
      setInvite(null);
      setHandoffTo({});
      setPending(null);
    };
    const handleHide = () => {
      clearSensitive();
    };
    const handleReturn = () => {
      clearSensitive();
      void loadList(false);
    };
    const handleVisibility = () => {
      if (document.hidden) handleHide();
      else handleReturn();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handleHide);
    window.addEventListener("pageshow", handleReturn);
    window.addEventListener("focus", handleReturn);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handleHide);
      window.removeEventListener("pageshow", handleReturn);
      window.removeEventListener("focus", handleReturn);
    };
  }, [capability, hidden, loadList]);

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
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess();
        return;
      }
      setInvite(null);
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code, ko) });
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { agentCode?: unknown; expiresAt?: unknown }
      : null;
    if (!envelope || typeof envelope.agentCode !== "string" || envelope.agentCode.length === 0
      || typeof envelope.expiresAt !== "number" || !Number.isFinite(envelope.expiresAt)) {
      setInvite(null);
      setActionError({
        code: "invalid-response",
        text: tr(
          ko,
          "초대 코드 응답 형식이 올바르지 않습니다. · invalid invite response",
          "초대 코드 응답 형식이 올바르지 않습니다.",
          "The invitation response is invalid.",
        ),
      });
      return;
    }
    setInvite({ agentCode: envelope.agentCode, expiresAt: envelope.expiresAt });
    setStatusNote(tr(
      ko,
      "에이전트 초대 코드를 발급했습니다. · invitation issued",
      "에이전트 초대 코드를 발급했습니다.",
      "Agent invitation code issued.",
    ));
  }

  async function mutate(ticket: StaffTicket, action: TicketAction, extra?: Record<string, unknown>) {
    if (pendingRef.current) return;
    const key = `${action}:${ticket.id}`;
    const seq = ++seqRef.current;
    pendingRef.current = key;
    setPending(key);
    setActionError(null);
    setStatusNote(null);
    mutationActive.current = true;
    const reply = await request({ action, id: ticket.id, version: ticket.version, ...extra });
    mutationActive.current = false;
    const needsList = deferredList.current;
    deferredList.current = false;
    if (!aliveRef.current || seq !== seqRef.current) return;
    if (!reply.ok) {
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess();
        return;
      }
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code, ko) });
      setItems([]);
      await loadList(true);
      return;
    }
    if (needsList) { setItems([]); if (!document.hidden) await loadList(false); else { pendingRef.current = null; setPending(null); } return; }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { ticket?: unknown }
      : null;
    const updated = envelope ? parseTicket(envelope.ticket) : null;
    if (!updated || updated.id !== ticket.id) {
      setActionError({
        code: "invalid-response",
        text: tr(
          ko,
          "서버 응답 형식이 올바르지 않습니다. 목록을 새로고침하세요. · invalid response",
          "서버 응답 형식이 올바르지 않습니다. 목록을 새로고침하세요.",
          "The server response is invalid. Refresh the list.",
        ),
      });
      setItems([]);
      await loadList(true);
      return;
    }
    pendingRef.current = null;
    setPending(null);
    const saved: StaffTicket = updated;
    setItems(current => current.map(item => (item.id === saved.id ? saved : item)));
    setStatusNote(localized(ACTION_DONE[action], ko));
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
      setActionError({
        code: "handoff-target-required",
        text: tr(
          ko,
          "인계 대상 담당자 ID를 입력하세요. · enter a handoff target ID",
          "인계 대상 담당자 ID를 입력하세요.",
          "Enter a handoff target agent ID.",
        ),
      });
      return;
    }
    void mutate(ticket, "handoff", { to });
  }

  if (capability !== "enabled" || hidden) return null;

  const principalId = session.principal.id;
  const activeItems = items.filter(item => ACTIVE_STATES.includes(item.state));
  const historyItems = items.filter(item => !ACTIVE_STATES.includes(item.state));
  const redesigned = ko !== undefined;
  const shownItems = redesigned
    ? (filter === "all" ? items : items.filter(item => item.state === filter))
    : [];
  const shownActive = redesigned ? [] : activeItems;
  const shownHistory = redesigned ? [] : historyItems;
  const countsReady = listState === "ready";
  const filterCount = (id: TicketFilter): number =>
    id === "all" ? items.length : items.filter(item => item.state === id).length;
  const selectedFilterLabel = filterLabel(filter);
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
      onQualityDenied={status => status === 403 ? denyAccess() : loseAccess()}
      ko={ko}
      now={now}
    />
  );

  return (
    <section className="support-tickets" data-testid="support-tickets" aria-labelledby={headingId}
      lang={ko === false ? "en" : "ko"}>
      <header className="support-tickets__header">
        <div className="support-tickets__intro">
          <h2 id={headingId}>
            {ko === undefined ? (
              <>지원 티켓 <span className="support-tickets__en" lang="en">Support tickets</span></>
            ) : ko ? "지원 티켓" : "Support tickets"}
          </h2>
          <p>
            {ko === false
              ? "Review and assign customer support requests for this site. Tickets do not grant actual remote device control."
              : "이 사이트의 고객 지원 요청을 확인하고 배정합니다. 티켓은 실제 원격 기기 제어 권한을 부여하지 않습니다."}
          </p>
        </div>
        <div className="support-tickets__toolbar" role="group"
          aria-label={tr(ko, "지원 티켓 도구", "지원 티켓 도구", "Support ticket tools")}>
          <button type="button" className="org-button" data-testid="ticket-invite" disabled={busy}
            aria-label={tr(ko, "에이전트 초대 코드 발급", "에이전트 초대 코드 발급", "Issue agent invitation code")}
            onClick={() => { void inviteAgent(); }}>
            {pending === "invite"
              ? tr(ko, "초대 코드 발급 중…", "초대 코드 발급 중…", "Issuing invitation code…")
              : tr(ko, "에이전트 초대 코드 발급", "에이전트 초대 코드 발급", "Issue agent invitation code")}
          </button>
          <button type="button" className="org-button" data-testid="ticket-refresh" disabled={busy}
            aria-label={tr(ko, "지원 티켓 목록 새로고침", "지원 티켓 목록 새로고침", "Refresh support ticket list")}
            onClick={() => { void runList(); }}>
            {pending === "list"
              ? tr(ko, "새로고침 중…", "새로고침 중…", "Refreshing…")
              : tr(ko, "목록 새로고침", "목록 새로고침", "Refresh list")}
          </button>
        </div>
      </header>

      {redesigned && (
        <div className="rc-ticket-filters" role="group"
          aria-label={ko ? "지원 티켓 상태 필터" : "Support ticket status filter"}>
          {FILTERS.map(id => {
            const label = filterLabel(id);
            return (
              <button key={id} type="button" className="rc-ticket-filters__tab"
                data-filter={id} aria-pressed={filter === id}
                onClick={() => setFilter(id)}>
                {ko ? label.ko : label.en}
                {countsReady && <span className="rc-ticket-filters__count">{filterCount(id)}</span>}
              </button>
            );
          })}
        </div>
      )}

      {invite && (
        <div className="support-tickets__invite" data-testid="ticket-invite-result">
          <p className="support-tickets__invite-title">
            {ko === undefined ? (
              <>에이전트 초대 코드 <span className="support-tickets__en" lang="en">Agent invitation code</span></>
            ) : ko ? "에이전트 초대 코드" : "Agent invitation code"}
          </p>
          <output className="support-tickets__agent-code" data-testid="ticket-agent-code">{invite.agentCode}</output>
          <p className="support-tickets__hint">
            {ko === false
              ? `6-digit code · valid until ${formatTime(invite.expiresAt, ko)}`
              : `6자리 코드 · ${formatTime(invite.expiresAt, ko)}까지 유효`}
          </p>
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
          {listError ?? (ko === false
            ? "Could not load the support ticket list."
            : "지원 티켓 목록을 불러오지 못했습니다.")}{" "}
          <button type="button" className="org-button" data-testid="ticket-retry" disabled={busy}
            onClick={() => { void runList(); }}>
            {tr(ko, "다시 불러오기", "다시 불러오기", "Retry")}
          </button>
        </p>
      )}

      {items.length === 0 && listState !== "error" && (
        <p className="support-tickets__empty" role="status">
          {listBusy
            ? tr(ko, "지원 티켓을 불러오는 중입니다. · loading", "지원 티켓을 불러오는 중입니다.", "Loading support tickets…")
            : tr(ko, "표시할 지원 티켓이 없습니다. · no tickets", "표시할 지원 티켓이 없습니다.", "No support tickets to show.")}
        </p>
      )}

      {redesigned && listState === "ready" && items.length > 0 && shownItems.length === 0 && (
        <p className="support-tickets__empty" role="status">
          {ko ? "이 필터에 표시할 지원 티켓이 없습니다." : "No support tickets in this filter."}
        </p>
      )}

      {redesigned && shownItems.length > 0 && (
        <div className="support-tickets__group">
          <div className="support-tickets__list-head">
            <h3>{ko ? selectedFilterLabel.ko : selectedFilterLabel.en}</h3>
            <span className="support-tickets__count">
              {tr(ko, `${shownItems.length}건`, `${shownItems.length}건`, `${shownItems.length}`)}
            </span>
          </div>
          <ul className="support-tickets__rows" role="list"
            aria-label={ko
              ? `${selectedFilterLabel.ko} 지원 티켓`
              : `${selectedFilterLabel.en} support tickets`}>
            {shownItems.map(renderRow)}
          </ul>
        </div>
      )}

      {shownActive.length > 0 && (
        <div className="support-tickets__group">
          <div className="support-tickets__list-head">
            <h3>
              {ko === undefined ? (
                <>진행 중 <span className="support-tickets__en" lang="en">Active</span></>
              ) : ko ? "진행 중" : "Active"}
            </h3>
            <span className="support-tickets__count">
              {tr(ko, `${shownActive.length}건`, `${shownActive.length}건`, `${shownActive.length}`)}
            </span>
          </div>
          <ul className="support-tickets__rows" role="list"
            aria-label={tr(ko, "진행 중 지원 티켓", "진행 중 지원 티켓", "Active support tickets")}>
            {shownActive.map(renderRow)}
          </ul>
        </div>
      )}

      {shownHistory.length > 0 && (
        <div className="support-tickets__group">
          <div className="support-tickets__list-head">
            <h3>
              {ko === undefined ? (
                <>지난 기록 <span className="support-tickets__en" lang="en">History</span></>
              ) : ko ? "지난 기록" : "History"}
            </h3>
            <span className="support-tickets__count">
              {tr(ko, `${shownHistory.length}건`, `${shownHistory.length}건`, `${shownHistory.length}`)}
            </span>
          </div>
          <ul className="support-tickets__rows" role="list"
            aria-label={tr(ko, "지난 지원 티켓", "지난 지원 티켓", "Ticket history")}>
            {shownHistory.map(renderRow)}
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
  readonly onQualityDenied: (status: number) => void;
  readonly ko?: boolean | undefined;
  readonly now: number;
};

function TicketRow({
  ticket, isOwner, pending, handoffTo, onHandoffToChange, onClaim, onStart, onHandoff, onClose,
  session, onQualityDenied, ko, now,
}: TicketRowProps) {
  const busy = pending !== null;
  const live = ticket.state === "assigned" || ticket.state === "active";
  const expiredLive = isExpiredLiveTicket(ticket, Math.max(now, Date.now()));
  const canClaim = !expiredLive && ticket.state === "waiting" && ticket.ownerId === null;
  const codeValid = ticket.code !== null && /^[0-9]{8}$/.test(ticket.code)
    && ticket.codeExpiresAt !== null && Number.isFinite(ticket.codeExpiresAt)
    && ticket.codeExpiresAt > Math.max(now, Date.now());
  const canStart = !expiredLive && isOwner && ticket.state === "assigned"
    && ticket.permissions?.allowViewScreen === true && codeValid;
  const canHandoff = !expiredLive && isOwner && live;
  const canClose = !expiredLive && isOwner && live;
  const hasActions = canClaim || canStart || canHandoff || canClose;
  const ticketLabel = tr(ko, `티켓 ${ticket.id}`, `티켓 ${ticket.id}`, `Ticket ${ticket.id}`);
  const granted = ticket.permissions
    ? PERMISSION_ROWS.filter(row => ticket.permissions?.[row.key] === true)
    : [];
  const working = (action: TicketAction) => pending === `${action}:${ticket.id}`;
  const topicLabel = TOPIC_LABELS[ticket.topic];

  return (
    <li className="support-tickets__row" data-testid={`ticket-row-${ticket.id}`}
      data-state={ticket.state} data-topic={ticket.topic} data-owner={isOwner ? "self" : "other"}>
      <div className="support-tickets__row-head">
        <strong className="support-tickets__topic">{topicLabel ? localized(topicLabel, ko) : ticket.topic}</strong>
        <span className={`support-tickets__state support-tickets__state--${ticket.state}`}>
          {localized(STATE_LABELS[ticket.state], ko)}
        </span>
        {isOwner && (
          <span className="support-tickets__badge">{tr(ko, "내 담당 · mine", "내 담당", "Mine")}</span>
        )}
      </div>

      <dl className="support-tickets__meta">
        <div>
          <dt>{tr(ko, "티켓 ID", "티켓 ID", "Ticket ID")}</dt>
          <dd className="support-tickets__mono">{ticket.id}</dd>
        </div>
        <div>
          <dt>{tr(ko, "버전", "버전", "Version")}</dt>
          <dd>{ticket.version}</dd>
        </div>
        <div>
          <dt>{tr(ko, "생성 시각", "생성 시각", "Created")}</dt>
          <dd>{formatTime(ticket.createdAt, ko)}</dd>
        </div>
        <div>
          <dt>{tr(ko, "만료 시각", "만료 시각", "Expires")}</dt>
          <dd>{formatTime(ticket.expiresAt, ko)}</dd>
        </div>
      </dl>

      {isOwner && !expiredLive ? (
        <div className="support-tickets__details" data-testid={`ticket-owner-details-${ticket.id}`}>
          <dl className="support-tickets__meta">
            <div>
              <dt>{tr(ko, "고객 이름", "고객 이름", "Customer name")}</dt>
              <dd>{ticket.name.trim() ? ticket.name : "-"}</dd>
            </div>
            <div>
              <dt>{tr(ko, "고객 메모", "고객 메모", "Customer note")}</dt>
              <dd>{ticket.note.trim() ? ticket.note : "-"}</dd>
            </div>
            <div>
              <dt>{tr(ko, "지원 코드", "지원 코드", "Support code")}</dt>
              <dd>
                {codeValid ? (
                  <>
                    <code className="support-tickets__code">{ticket.code}</code>
                    {ticket.codeExpiresAt !== null && (
                      <span className="support-tickets__hint">
                        {ko === false
                          ? ` · valid until ${formatTime(ticket.codeExpiresAt, ko)}`
                          : ` · ${formatTime(ticket.codeExpiresAt, ko)}까지 유효`}
                      </span>
                    )}
                  </>
                ) : (ko === false ? "No valid code" : "유효한 코드 없음")}
              </dd>
            </div>
          </dl>
          <div className="support-tickets__permissions">
            <p className="support-tickets__permissions-title">
              {ko === undefined ? (
                <>고객 동의 권한 <span className="support-tickets__en" lang="en">Consented permissions (information only)</span></>
              ) : ko ? "고객 동의 권한" : "Consented permissions (information only)"}
            </p>
            {granted.length === 0 ? (
              <p className="support-tickets__permissions-none">
                {tr(ko, "허용된 권한 없음 · no permissions granted", "허용된 권한 없음", "No permissions granted")}
              </p>
            ) : (
              <ul className="support-tickets__permission-list"
                aria-label={tr(ko, "허용된 권한", "허용된 권한", "Granted permissions")}>
                {granted.map(row => <li key={row.key}>{localized(row.label, ko)}</li>)}
              </ul>
            )}
            <p className="support-tickets__hint">
              {tr(
                ko,
                "이 티켓은 원격 기기 제어를 직접 수행하지 않습니다. · no remote control is granted",
                "이 티켓은 원격 기기 제어를 직접 수행하지 않습니다.",
                "This ticket does not itself perform remote device control.",
              )}
            </p>
          </div>
          {ticket.state === "active" && (
            <LiveTicketQuality session={session} ticket={ticket} onDenied={onQualityDenied} ko={ko} />
          )}
        </div>
      ) : !isOwner ? (
        <p className="support-tickets__restricted">
          {ko === undefined ? (
            <>고객 정보·지원 코드·권한은 담당자에게만 표시됩니다.{" "}
              <span className="support-tickets__en" lang="en">Owner only</span></>
          ) : ko
            ? "고객 정보·지원 코드·권한은 담당자에게만 표시됩니다."
            : "Customer details, support code, and permissions are shown to the assignee only."}
        </p>
      ) : null}

      {hasActions && (
        <div className="support-tickets__actions" role="group"
          aria-label={tr(ko, `${ticketLabel} 작업`, `${ticketLabel} 작업`, `${ticketLabel} actions`)}>
          {canClaim && (
            <button type="button" className="org-button" data-testid="ticket-claim" disabled={busy}
              aria-label={tr(ko, `${ticketLabel} 담당 배정`, `${ticketLabel} 담당 배정`, `${ticketLabel} claim`)}
              onClick={onClaim}>
              {working("claim")
                ? tr(ko, "배정 중…", "배정 중…", "Claiming…")
                : tr(ko, "담당 배정 · Claim", "담당 배정", "Claim")}
            </button>
          )}
          {canStart && (
            <button type="button" className="org-button" data-testid="ticket-start" disabled={busy}
              aria-label={tr(ko, `${ticketLabel} 지원 시작`, `${ticketLabel} 지원 시작`, `${ticketLabel} start support`)}
              onClick={onStart}>
              {working("start")
                ? tr(ko, "시작 중…", "시작 중…", "Starting…")
                : tr(ko, "지원 시작 · Start", "지원 시작", "Start")}
            </button>
          )}
          {canHandoff && (
            <div className="support-tickets__handoff">
              <label className="support-tickets__field">
                {tr(ko, "인계 대상 담당자 ID", "인계 대상 담당자 ID", "Handoff target agent ID")}
                <input type="text" value={handoffTo} maxLength={200} autoComplete="off" spellCheck={false}
                  data-testid="ticket-to"
                  placeholder={tr(ko, "담당자 ID (member ID)", "담당자 ID", "Agent ID")} disabled={busy}
                  onChange={event => onHandoffToChange(event.target.value)} />
              </label>
              <button type="button" className="org-button" data-testid="ticket-handoff" disabled={busy}
                aria-label={tr(
                  ko,
                  `${ticketLabel} 다른 담당자에게 인계`,
                  `${ticketLabel} 다른 담당자에게 인계`,
                  `${ticketLabel} hand off to another agent`,
                )}
                onClick={onHandoff}>
                {working("handoff")
                  ? tr(ko, "인계 중…", "인계 중…", "Handing off…")
                  : tr(ko, "인계 · Handoff", "인계", "Hand off")}
              </button>
            </div>
          )}
          {canClose && (
            <button type="button" className="org-button" data-testid="ticket-close" disabled={busy}
              aria-label={tr(ko, `${ticketLabel} 종료`, `${ticketLabel} 종료`, `${ticketLabel} close`)}
              onClick={onClose}>
              {working("close")
                ? tr(ko, "종료 중…", "종료 중…", "Closing…")
                : tr(ko, "티켓 종료 · Close", "티켓 종료", "Close ticket")}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
