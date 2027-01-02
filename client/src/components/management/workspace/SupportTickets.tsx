import { useCallback, useEffect, useId, useRef, useState } from "react";
import { FruitIllustration, type FruitIllustrationId } from "../../../customer/FruitIllustrations";
import { LiveTicketQuality } from "./LiveTicketQuality";
import "./supportTickets.css";

export type SupportTicketSession = {
  readonly scopeRevision: string;
  readonly principal: { readonly id: string };
};

type TicketState = "waiting" | "assigned" | "active" | "cancelled" | "closed" | "expired";
type TicketAction = "claim" | "start" | "handoff" | "close";
type HostState = "none" | "starting" | "connected" | "stopping" | "stopped" | "failed";
type ConsentState = "none" | "granted" | "expired" | "revoked";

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
  readonly hostState: HostState;
  readonly hostUpdatedAt: number | null;
  readonly consentState: ConsentState;
  readonly hasExplicitConsentState: boolean;
  readonly readOnlyHostEvidence: boolean;
};

type TicketTarget = {
  readonly id: string;
  readonly label: string;
};

type TicketCounts = Readonly<Record<TicketFilter, number>>;

type StaffReply =
  | { readonly ok: true; readonly data: unknown; readonly aborted: boolean }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly aborted: boolean };

type Capability = "checking" | "enabled" | "disabled";
type ListState = "idle" | "loading" | "ready" | "error";
type AuthorityBlock = "denied" | "conflict";
type TicketFilter = "all" | TicketState;

type LocalizedText = {
  readonly ko: string;
  readonly en: string;
  readonly bilingual: string;
};

type PendingStartNotice = {
  readonly ticketId: string;
  readonly version: number;
  readonly state: TicketState;
  readonly hostState: HostState;
  readonly ownerId: string | null;
  readonly consentState: ConsentState;
};

type StatusNotice = {
  readonly text: string;
  readonly pendingStart?: PendingStartNotice | undefined;
};

// Transient invitation shown in the console. `invitationId` is null only for
// legacy issue replies that did not include one; no synthetic id is invented.
type IssuedInvite = {
  readonly agentCode: string;
  readonly expiresAt: number;
  readonly invitationId: string | null;
};

const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INVITATION_AGENT_CODE = /^[0-9]{6}$/;
const STAFF_ENDPOINT = "/api/management/support-tickets";
const CAPABILITIES_ENDPOINT = "/api/support/capabilities";
const REFRESH_INTERVAL_MS = 20_000;
const SILENT_LOAD_TIMEOUT_MS = 10_000;
const SESSION_LOST_COOLDOWN_MS = 10_000;

// Only an opaque scope key and timestamp live here; nothing is persisted.
let automaticSessionLostGuard: { readonly scopeKey: string; readonly at: number } | null = null;

function allowSessionLostNotification(scopeKey: string, force: boolean): boolean {
  const now = Date.now();
  if (!force && automaticSessionLostGuard !== null
    && automaticSessionLostGuard.scopeKey === scopeKey
    && Math.max(0, now - automaticSessionLostGuard.at) < SESSION_LOST_COOLDOWN_MS) {
    return false;
  }
  automaticSessionLostGuard = { scopeKey, at: now };
  return true;
}
const TICKET_STATES: readonly TicketState[] = ["waiting", "assigned", "active", "cancelled", "closed", "expired"];
const HOST_STATES: readonly HostState[] = ["none", "starting", "connected", "stopping", "stopped", "failed"];
const CONSENT_STATES: readonly ConsentState[] = ["none", "granted", "expired", "revoked"];
const ACTIVE_STATES: readonly TicketState[] = ["waiting", "assigned", "active"];

function isExpiredLiveTicket(ticket: StaffTicket, at: number): boolean {
  return ACTIVE_STATES.includes(ticket.state)
    && Number.isFinite(ticket.expiresAt)
    && ticket.expiresAt <= at;
}

function hasHostLifecycleEvidence(ticket: Pick<StaffTicket, "hostState">): boolean {
  return ticket.hostState === "failed" || ticket.hostState === "stopping";
}

function toHostEvidence(ticket: StaffTicket): StaffTicket {
  return {
    id: ticket.id,
    topic: ticket.topic,
    state: ticket.state,
    version: ticket.version,
    createdAt: ticket.createdAt,
    expiresAt: ticket.expiresAt,
    ownerId: null,
    code: null,
    codeExpiresAt: null,
    permissions: null,
    name: "",
    note: "",
    hostState: ticket.hostState,
    hostUpdatedAt: ticket.hostUpdatedAt,
    consentState: "none",
    hasExplicitConsentState: false,
    readOnlyHostEvidence: true,
  };
}

function retainHostEvidence(items: readonly StaffTicket[]): readonly StaffTicket[] {
  return items.filter(hasHostLifecycleEvidence).map(toHostEvidence);
}

function isFutureTimestamp(value: number | null, at: number): value is number {
  return value !== null && Number.isFinite(value) && value > at;
}

function isConsentExpired(ticket: StaffTicket, at: number): boolean {
  // Consent is bounded by both the support code deadline and the ticket itself,
  // including a host-confirmed active session; manual consent without a code
  // deadline stays valid until the ticket expires.
  if (Number.isFinite(ticket.expiresAt) && ticket.expiresAt <= at) return true;
  if (ticket.codeExpiresAt === null || !Number.isFinite(ticket.codeExpiresAt)) return false;
  return ticket.codeExpiresAt <= at;
}

function hostBlocksStart(state: HostState): boolean {
  return state === "starting" || state === "connected" || state === "stopping" || state === "failed";
}

function isPendingHostState(state: HostState): boolean {
  return state === "starting" || state === "none";
}

function isStartEligible(ticket: StaffTicket, principalId: string, at: number): boolean {
  return !ticket.readOnlyHostEvidence
    && ticket.state === "assigned"
    && ticket.ownerId !== null
    && ticket.ownerId === principalId
    && Number.isFinite(ticket.expiresAt)
    && ticket.expiresAt > at
    && isFutureTimestamp(ticket.codeExpiresAt, at)
    && ticket.permissions?.allowViewScreen === true
    && ticket.consentState === "granted";
}

function canStartTicket(ticket: StaffTicket, principalId: string, at: number): boolean {
  return isStartEligible(ticket, principalId, at) && !hostBlocksStart(ticket.hostState);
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
  waiting: { ko: "접수 중", en: "Receiving", bilingual: "대기 중 · waiting" },
  assigned: { ko: "배정됨", en: "Assigned", bilingual: "배정됨 · assigned" },
  active: { ko: "처리 중", en: "Processing", bilingual: "진행 중 · active" },
  cancelled: { ko: "취소됨", en: "Cancelled", bilingual: "취소됨 · cancelled" },
  closed: { ko: "종료됨", en: "Closed", bilingual: "종료됨 · closed" },
  expired: { ko: "만료됨", en: "Expired", bilingual: "만료됨 · expired" },
};

const HOST_LABELS: Readonly<Record<HostState, LocalizedText>> = {
  none: { ko: "호스트 확인 필요", en: "Host confirmation required", bilingual: "호스트 확인 필요 · host confirmation required" },
  starting: { ko: "호스트 시작 중", en: "Host starting", bilingual: "호스트 시작 중 · host starting" },
  connected: { ko: "호스트 연결 확인됨", en: "Host confirmed connected", bilingual: "호스트 연결 확인됨 · host confirmed connected" },
  stopping: { ko: "호스트 중지 중", en: "Host stopping", bilingual: "호스트 중지 중 · host stopping" },
  stopped: { ko: "호스트 중지 확인됨", en: "Host confirmed stopped", bilingual: "호스트 중지 확인됨 · host confirmed stopped" },
  failed: { ko: "호스트 연결 실패", en: "Host connection failed", bilingual: "호스트 연결 실패 · host connection failed" },
};

const HOST_IDLE_LABEL: LocalizedText = {
  ko: "호스트 연결 없음",
  en: "No host connection",
  bilingual: "호스트 연결 없음 · no host connection",
};

const CONSENT_LABELS: Readonly<Record<ConsentState, LocalizedText>> = {
  none: { ko: "고객 동의 없음", en: "No customer consent", bilingual: "고객 동의 없음 · no customer consent" },
  granted: { ko: "고객 동의됨", en: "Customer consent granted", bilingual: "고객 동의됨 · customer consent granted" },
  expired: { ko: "고객 동의 만료됨", en: "Customer consent expired", bilingual: "고객 동의 만료됨 · customer consent expired" },
  revoked: { ko: "고객 동의 철회됨", en: "Customer consent revoked", bilingual: "고객 동의 철회됨 · customer consent revoked" },
};

const TOPIC_LABELS: Readonly<Record<string, LocalizedText>> = {
  apple: { ko: "사과", en: "Apple", bilingual: "사과 · apple" },
  banana: { ko: "바나나", en: "Banana", bilingual: "바나나 · banana" },
  peach: { ko: "복숭아", en: "Peach", bilingual: "복숭아 · peach" },
  grape: { ko: "포도", en: "Grape", bilingual: "포도 · grape" },
  pineapple: { ko: "파인애플", en: "Pineapple", bilingual: "파인애플 · pineapple" },
};

const FRUIT_IDS: readonly FruitIllustrationId[] = ["apple", "banana", "peach", "grape", "pineapple"];

function fruitIdFor(topic: string): FruitIllustrationId | null {
  return (FRUIT_IDS as readonly string[]).includes(topic) ? (topic as FruitIllustrationId) : null;
}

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
const HANDOFF_TARGET_REQUIRED: LocalizedText = {
  ko: "인계 대상 담당자를 선택하세요.",
  en: "Select a handoff target agent.",
  bilingual: "인계 대상 담당자를 선택하세요. · select a handoff target",
};
const HANDOFF_CLEARS_HINT: LocalizedText = {
  ko: "인계하면 현재 동의가 해제되며 새 담당자에 대해 고객이 다시 확인해야 합니다.",
  en: "Handoff clears current consent; the customer must confirm again for the new assignee.",
  bilingual: "인계하면 현재 동의가 해제됩니다 · handoff clears consent",
};
const NO_TARGETS: LocalizedText = {
  ko: "인계할 수 있는 담당자가 없습니다.",
  en: "No eligible handoff target is available.",
  bilingual: "인계할 수 있는 담당자가 없습니다. · no eligible target",
};
const START_PENDING_LABEL: LocalizedText = {
  ko: "시작 확인 대기 중",
  en: "Start pending — host confirmation required",
  bilingual: "시작 확인 대기 중 · start pending",
};
const START_WAITING_HOST: LocalizedText = {
  ko: "시작 요청이 접수되었습니다. 호스트 확인을 기다리는 중입니다.",
  en: "Start request recorded. Waiting for host confirmation.",
  bilingual: "시작 요청 접수됨 · waiting for host confirmation",
};
const START_NOT_READY: LocalizedText = {
  ko: "지금은 지원을 시작할 수 없습니다. 티켓을 새로고침하세요.",
  en: "This ticket cannot be started now. Refresh the ticket.",
  bilingual: "지원 시작 불가 · refresh the ticket",
};
const HOST_UNAVAILABLE_HINT: LocalizedText = {
  ko: "네이티브 기기 지원 연동을 사용할 수 없습니다. 접수와 인계는 계속 사용할 수 있습니다.",
  en: "Native device support integration is unavailable. Intake and handoff are still usable.",
  bilingual: "네이티브 기기 지원 연동을 사용할 수 없습니다. 접수와 인계는 계속 사용할 수 있습니다. · native device support integration unavailable; intake and handoff still usable",
};
const STOP_PENDING_LABEL: LocalizedText = {
  ko: "종료 확인 대기 중",
  en: "Close pending — host stopping",
  bilingual: "종료 확인 대기 중 · close pending",
};
const NO_HOST_EVIDENCE_HINT: LocalizedText = {
  ko: "연결 상태는 호스트 확인 영수증이 있을 때만 표시됩니다.",
  en: "Connection status is shown only from a trusted host receipt.",
  bilingual: "연결 상태는 호스트 확인 영수증이 있을 때만 표시됩니다. · host receipt required",
};
const PAGE_LABEL: LocalizedText = { ko: "페이지", en: "Page", bilingual: "페이지 · page" };
const PREV_PAGE: LocalizedText = { ko: "이전 페이지", en: "Previous page", bilingual: "이전 페이지 · previous" };
const NEXT_PAGE: LocalizedText = { ko: "다음 페이지", en: "Next page", bilingual: "다음 페이지 · next" };

function filterLabel(id: TicketFilter): LocalizedText {
  return id === "all" ? ALL_FILTER : STATE_LABELS[id];
}

function hostStateLabel(ticket: Pick<StaffTicket, "state" | "hostState">): LocalizedText {
  if (ticket.hostState === "none" && ticket.state !== "active") return HOST_IDLE_LABEL;
  return HOST_LABELS[ticket.hostState];
}

function emptyCounts(): Record<TicketFilter, number> {
  return { all: 0, waiting: 0, assigned: 0, active: 0, cancelled: 0, closed: 0, expired: 0 };
}

function localCounts(items: readonly StaffTicket[]): TicketCounts {
  const counts = emptyCounts();
  counts.all = items.length;
  for (const item of items) counts[item.state] += 1;
  return counts;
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
  if (status === 503 && code === "host-unavailable") return localized(HOST_UNAVAILABLE_HINT, ko);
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

function parseTicket(
  value: unknown,
  hostFallback?: Pick<StaffTicket, "hostState" | "hostUpdatedAt">,
): StaffTicket | null {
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
  if (raw.codeExpiresAt !== null
    && (typeof raw.codeExpiresAt !== "number" || !Number.isFinite(raw.codeExpiresAt))) return null;
  const permissions = raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions)
    ? raw.permissions as TicketPermissions
    : null;
  let hostState: HostState = hostFallback?.hostState ?? "none";
  if (raw.hostState !== undefined) {
    if (typeof raw.hostState !== "string" || !(HOST_STATES as readonly string[]).includes(raw.hostState)) return null;
    hostState = raw.hostState as HostState;
  }
  let hostUpdatedAt: number | null = hostFallback?.hostUpdatedAt ?? null;
  if (raw.hostUpdatedAt !== undefined) {
    if (raw.hostUpdatedAt === null) hostUpdatedAt = null;
    else if (typeof raw.hostUpdatedAt !== "number" || !Number.isFinite(raw.hostUpdatedAt)) return null;
    else hostUpdatedAt = raw.hostUpdatedAt;
  }
  let consentState: ConsentState;
  let hasExplicitConsentState = false;
  if (raw.consentState !== undefined) {
    if (typeof raw.consentState !== "string" || !(CONSENT_STATES as readonly string[]).includes(raw.consentState)) return null;
    consentState = raw.consentState as ConsentState;
    hasExplicitConsentState = true;
  } else {
    // Legacy tickets predate the explicit consent state and only carried permissions.
    consentState = permissions !== null ? "granted" : "none";
  }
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
    hostState,
    hostUpdatedAt,
    consentState,
    hasExplicitConsentState,
    readOnlyHostEvidence: false,
  };
}

function parseCounts(value: unknown): TicketCounts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const counts = emptyCounts();
  for (const key of FILTERS) {
    const entry = raw[key];
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) return null;
    counts[key] = entry;
  }
  return counts;
}

function parseTargets(value: unknown, selfId: string): readonly TicketTarget[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const targets: TicketTarget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const raw = entry as Record<string, unknown>;
    const id = raw.id;
    const label = raw.label;
    if (typeof id !== "string" || id.length === 0) return null;
    if (typeof label !== "string" || label.trim().length === 0) return null;
    if (id === selfId || seen.has(id)) continue;
    seen.add(id);
    targets.push({ id, label });
  }
  return targets;
}

function parseCursor(value: unknown): { ok: true; next: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, next: null };
  if (typeof value !== "string") return { ok: false };
  return { ok: true, next: value.length > 0 ? value : null };
}

function hasValidInvitationConfirmation(envelope: Record<string, unknown>, selfId: string): boolean {
  if (envelope.invitationActive !== true) return false;
  if (!Array.isArray(envelope.items)) return false;
  for (const entry of envelope.items) {
    if (!parseTicket(entry)) return false;
  }
  if (envelope.counts !== undefined && envelope.counts !== null && !parseCounts(envelope.counts)) return false;
  if (!parseCursor(envelope.next).ok) return false;
  return parseTargets(envelope.targets, selfId) !== null;
}

export type SupportTicketsProps = {
  readonly session: SupportTicketSession;
  readonly onSessionLost?: () => void;
  readonly ko?: boolean | undefined;
};

export function SupportTickets({ session, onSessionLost, ko }: SupportTicketsProps) {
  const headingId = useId();
  const scopeKey = `${session.scopeRevision}\u0000${session.principal.id}`;
  const [capability, setCapability] = useState<Capability>("checking");
  const [hidden, setHidden] = useState(false);
  const [authorityBlock, setAuthorityBlock] = useState<AuthorityBlock | null>(null);
  const [hostStartAvailable, setHostStartAvailable] = useState(false);
  const [items, setItems] = useState<readonly StaffTicket[]>([]);
  const [counts, setCounts] = useState<TicketCounts | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [targets, setTargets] = useState<readonly TicketTarget[]>([]);
  const [cursorStack, setCursorStack] = useState<readonly (string | undefined)[]>([]);
  const [listState, setListState] = useState<ListState>("idle");
  const [listError, setListError] = useState<string | null>(null);
  const [listBlocked, setListBlocked] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ code: string; text: string } | null>(null);
  const [statusNote, setStatusNote] = useState<StatusNotice | null>(null);
  const [invite, setInvite] = useState<IssuedInvite | null>(null);
  const [handoffTo, setHandoffTo] = useState<Readonly<Record<string, string>>>({});
  const [filter, setFilter] = useState<TicketFilter>("all");
  const [now, setNow] = useState(() => Date.now());

  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const mutationActive = useRef(false);
  const deferredList = useRef(false);
  const preserveErrorOnReturnRef = useRef(false);
  const silentLoadActiveRef = useRef(false);
  const silentLoadTokenRef = useRef(0);
  const silentAbortRef = useRef<AbortController | null>(null);
  const silentTimerRef = useRef<number | null>(null);
  const pageHiddenRef = useRef(false);
  const blurredRef = useRef(false);
  const pendingSilentReloadRef = useRef(false);
  const pendingRef = useRef<string | null>(null);
  const listBlockedRef = useRef(false);
  const hostStartAvailableRef = useRef(false);
  const sessionLostRef = useRef(onSessionLost);
  const sessionLostNotifiedRef = useRef(false);
  const qualityRevalidatedRef = useRef<Set<string>>(new Set());
  const activeRequests = useRef<Set<AbortController>>(new Set());
  const scopeKeyRef = useRef(scopeKey);
  const previousScopeRef = useRef(scopeKey);
  const filterRef = useRef<TicketFilter>("all");
  const cursorRef = useRef<string | undefined>(undefined);
  // Mirrors the displayed invitation so list requests can carry its id without
  // making the list loader depend on invitation state.
  const inviteRef = useRef<IssuedInvite | null>(null);
  scopeKeyRef.current = scopeKey;

  useEffect(() => {
    sessionLostRef.current = onSessionLost;
  }, [onSessionLost]);

  const applyHostStartAvailable = useCallback((value: unknown) => {
    const available = value === true;
    hostStartAvailableRef.current = available;
    setHostStartAvailable(available);
  }, []);

  const abortOutstanding = useCallback(() => {
    const controllers = Array.from(activeRequests.current);
    activeRequests.current.clear();
    for (const controller of controllers) controller.abort();
  }, []);

  const stopSilentTimer = useCallback(() => {
    if (silentTimerRef.current !== null) {
      window.clearTimeout(silentTimerRef.current);
      silentTimerRef.current = null;
    }
  }, []);

  const cancelSilentLoad = useCallback(() => {
    silentLoadTokenRef.current += 1;
    silentLoadActiveRef.current = false;
    pendingSilentReloadRef.current = false;
    stopSilentTimer();
    const controller = silentAbortRef.current;
    silentAbortRef.current = null;
    if (controller !== null) controller.abort();
  }, [stopSilentTimer]);

  const isSensitiveHidden = useCallback(() => (
    document.hidden || pageHiddenRef.current || blurredRef.current
  ), []);

  const clearInvite = useCallback((expected?: IssuedInvite | null) => {
    if (expected !== undefined && inviteRef.current !== expected) return;
    inviteRef.current = null;
    setInvite(null);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pendingRef.current = null;
      cancelSilentLoad();
      const controllers = Array.from(activeRequests.current);
      activeRequests.current.clear();
      for (const controller of controllers) controller.abort();
    };
  }, [cancelSilentLoad]);

  // Remember genuine backgrounding independently of whether the surface is
  // currently allowed to run its visibility effects.
  useEffect(() => {
    const trackBlur = () => { blurredRef.current = true; };
    const trackFocus = () => {
      blurredRef.current = false;
      pageHiddenRef.current = false;
    };
    const trackPageHide = () => { pageHiddenRef.current = true; };
    const trackPageShow = () => {
      pageHiddenRef.current = false;
      blurredRef.current = false;
    };
    const trackVisibility = () => {
      if (!document.hidden) {
        blurredRef.current = false;
        pageHiddenRef.current = false;
      }
    };
    window.addEventListener("blur", trackBlur);
    window.addEventListener("focus", trackFocus);
    window.addEventListener("pagehide", trackPageHide);
    window.addEventListener("pageshow", trackPageShow);
    document.addEventListener("visibilitychange", trackVisibility);
    return () => {
      window.removeEventListener("blur", trackBlur);
      window.removeEventListener("focus", trackFocus);
      window.removeEventListener("pagehide", trackPageHide);
      window.removeEventListener("pageshow", trackPageShow);
      document.removeEventListener("visibilitychange", trackVisibility);
    };
  }, []);

  // Scope or identity change: abort work from the old scope and drop every
  // authority-gated state before the list loader fetches for the new scope.
  useEffect(() => {
    if (previousScopeRef.current === scopeKey) return;
    previousScopeRef.current = scopeKey;
    seqRef.current += 1;
    abortOutstanding();
    cancelSilentLoad();
    deferredList.current = false;
    mutationActive.current = false;
    pendingRef.current = null;
    cursorRef.current = undefined;
    sessionLostNotifiedRef.current = false;
    qualityRevalidatedRef.current.clear();
    preserveErrorOnReturnRef.current = false;
    setHidden(false);
    setAuthorityBlock(null);
    applyHostStartAvailable(false);
    setItems([]);
    setCounts(null);
    setNextCursor(null);
    setTargets([]);
    setCursorStack([]);
    clearInvite();
    setHandoffTo({});
    setStatusNote(null);
    setActionError(null);
    setPending(null);
    listBlockedRef.current = false;
    setListBlocked(false);
    setListState("idle");
    setListError(null);
  }, [abortOutstanding, applyHostStartAvailable, cancelSilentLoad, clearInvite, scopeKey]);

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

  const request = useCallback(async (
    body: Record<string, unknown>,
    providedController?: AbortController,
  ): Promise<StaffReply> => {
    const controller = providedController ?? new AbortController();
    activeRequests.current.add(controller);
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
        signal: controller.signal,
      });
      const payload: unknown = await response.json().catch(() => null);
      if (response.status === 200) {
        return { ok: true, data: payload, aborted: controller.signal.aborted };
      }
      const code = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error
        : "unknown";
      return { ok: false, status: response.status, code, aborted: controller.signal.aborted };
    } catch {
      const aborted = controller.signal.aborted;
      return { ok: false, status: 0, code: aborted ? "aborted" : "network", aborted };
    } finally {
      activeRequests.current.delete(controller);
    }
  }, [session.scopeRevision]);

  const clearSensitiveState = useCallback(() => {
    applyHostStartAvailable(false);
    setItems([]);
    setCounts(null);
    setNextCursor(null);
    setTargets([]);
    setCursorStack([]);
    clearInvite();
    setHandoffTo({});
    setStatusNote(null);
    setActionError(null);
    setPending(null);
    setListError(null);
  }, [applyHostStartAvailable, clearInvite]);

  const invalidateOperations = useCallback(() => {
    seqRef.current += 1;
    abortOutstanding();
    cancelSilentLoad();
    deferredList.current = false;
    mutationActive.current = false;
    pendingRef.current = null;
    cursorRef.current = undefined;
    preserveErrorOnReturnRef.current = false;
  }, [abortOutstanding, cancelSilentLoad]);

  const notifySessionLostOnce = useCallback((force = false) => {
    const callback = sessionLostRef.current;
    if (!callback) return;
    if (!force && sessionLostNotifiedRef.current) return;
    if (!allowSessionLostNotification(scopeKeyRef.current, force)) {
      sessionLostNotifiedRef.current = true;
      return;
    }
    sessionLostNotifiedRef.current = true;
    callback();
  }, []);

  const loseAccess = useCallback(() => {
    invalidateOperations();
    clearSensitiveState();
    setAuthorityBlock(null);
    setHidden(true);
    setListState("idle");
    notifySessionLostOnce(true);
  }, [clearSensitiveState, invalidateOperations, notifySessionLostOnce]);

  const blockListAccess = useCallback((status: 403 | 409, code: string, forceNotify = false) => {
    invalidateOperations();
    clearSensitiveState();
    listBlockedRef.current = true;
    setListBlocked(true);
    setAuthorityBlock(status === 409 ? "conflict" : "denied");
    setListState("error");
    setListError(errorText(status, code, ko));
    notifySessionLostOnce(forceNotify);
  }, [clearSensitiveState, invalidateOperations, ko, notifySessionLostOnce]);

  // 403: drop stale rows/invitation, notify the main surface once, and stop
  // automatic rechecks until an intentional list retry or a scope change.
  const denyAccess = useCallback((manual = false) => {
    blockListAccess(403, "forbidden", manual);
  }, [blockListAccess]);

  const degradeToHostEvidence = useCallback(() => {
    setHandoffTo({});
    setTargets([]);
    if (isSensitiveHidden()) setItems([]);
    else setItems(retainHostEvidence);
  }, [isSensitiveHidden]);

  const failList = useCallback((message: string) => {
    degradeToHostEvidence();
    applyHostStartAvailable(false);
    cursorRef.current = undefined;
    setCounts(null);
    setNextCursor(null);
    setCursorStack([]);
    clearInvite();
    listBlockedRef.current = true;
    setListBlocked(true);
    setListState("error");
    setListError(message);
  }, [applyHostStartAvailable, clearInvite, degradeToHostEvidence]);

  const settleStaleInviteReadback = useCallback((
    reply: StaffReply,
    inviteAtCall: IssuedInvite | null,
    requestedInvitationId: string | null,
  ) => {
    if (inviteAtCall === null || inviteRef.current !== inviteAtCall) return;
    if (reply.ok) {
      const envelope = reply.data && typeof reply.data === "object" && !Array.isArray(reply.data)
        ? reply.data as Record<string, unknown>
        : null;
      if (requestedInvitationId !== null && envelope !== null
        && hasValidInvitationConfirmation(envelope, session.principal.id)) {
        return;
      }
    }
    clearInvite(inviteAtCall);
  }, [clearInvite, session.principal.id]);

  type LoadOptions = {
    readonly preserveActionError?: boolean;
    readonly silent?: boolean;
    readonly supersedeSilent?: boolean;
    readonly manual?: boolean;
    readonly state?: TicketFilter;
    readonly cursor?: string | undefined;
  };

  const loadList = useCallback(async (options?: LoadOptions): Promise<void> => {
    if (mutationActive.current) { deferredList.current = true; return; }
    const preserveActionError = options?.preserveActionError ?? false;
    const silent = options?.silent ?? false;
    const manual = options?.manual ?? false;
    const supersedeSilent = options?.supersedeSilent ?? false;
    if (silent && pendingRef.current) return;
    if (silent && silentLoadActiveRef.current) {
      if (!supersedeSilent) {
        pendingSilentReloadRef.current = true;
        return;
      }
      cancelSilentLoad();
    } else if (!silent && silentLoadActiveRef.current) {
      cancelSilentLoad();
    }
    pendingSilentReloadRef.current = false;
    let inviteAtCall: IssuedInvite | null = null;
    let scopeAtCall = scopeKeyRef.current;
    const silentToken = silent ? silentLoadTokenRef.current + 1 : 0;
    let silentController: AbortController | null = null;
    if (silent) {
      silentLoadTokenRef.current = silentToken;
      silentLoadActiveRef.current = true;
      silentController = new AbortController();
      silentAbortRef.current = silentController;
      stopSilentTimer();
      const controller = silentController;
      silentTimerRef.current = window.setTimeout(() => {
        if (silentLoadTokenRef.current !== silentToken || silentAbortRef.current !== controller) return;
        silentLoadTokenRef.current += 1;
        silentLoadActiveRef.current = false;
        silentAbortRef.current = null;
        silentTimerRef.current = null;
        pendingSilentReloadRef.current = false;
        controller.abort();
        if (aliveRef.current && scopeKeyRef.current === scopeAtCall
          && inviteAtCall !== null
          && inviteRef.current === inviteAtCall) {
          clearInvite(inviteAtCall);
        }
      }, SILENT_LOAD_TIMEOUT_MS);
    }
    const state = options?.state ?? filterRef.current;
    const pageCursor = options && Object.prototype.hasOwnProperty.call(options, "cursor")
      ? options.cursor
      : cursorRef.current;
    const seq = ++seqRef.current;
    if (!silent) {
      pendingRef.current = "list";
      setPending("list");
      setListState("loading");
      setListError(null);
    }
    if (!preserveActionError) setActionError(null);
    inviteAtCall = inviteRef.current;
    const requestedInvitationId = inviteAtCall !== null
      && inviteAtCall.invitationId !== null
      && Number.isFinite(inviteAtCall.expiresAt)
      && inviteAtCall.expiresAt > Date.now()
      ? inviteAtCall.invitationId
      : null;
    const body: Record<string, unknown> = { action: "list" };
    if (state !== "all") body.state = state;
    if (pageCursor) body.cursor = pageCursor;
    if (requestedInvitationId !== null) body.invitationId = requestedInvitationId;
    scopeAtCall = scopeKeyRef.current;
    let reply: StaffReply;
    try {
      reply = await request(body, silentController ?? undefined);
    } finally {
      if (silent && silentLoadTokenRef.current === silentToken) {
        stopSilentTimer();
        silentLoadActiveRef.current = false;
        silentAbortRef.current = null;
      }
    }
    try {
    if (!aliveRef.current || scopeKeyRef.current !== scopeAtCall) return;
    if (silent && silentLoadTokenRef.current !== silentToken) return;
    if (reply.aborted) {
      if (!silent && seq === seqRef.current && pendingRef.current === "list") {
        pendingRef.current = null;
        setPending(null);
      }
      return;
    }
    if (seq !== seqRef.current) {
      settleStaleInviteReadback(reply, inviteAtCall, requestedInvitationId);
      if (reply.ok) return;
      if (reply.status === 401) loseAccess();
      else if (reply.status === 403) denyAccess(manual);
      else if (reply.status === 409) blockListAccess(409, reply.code);
      else applyHostStartAvailable(false);
      return;
    }
    if (!silent && pendingRef.current === "list") {
      pendingRef.current = null;
      setPending(null);
    }
    const invalidList = () => {
      failList(tr(
        ko,
        "지원 티켓 목록 형식이 올바르지 않습니다. · invalid list response",
        "지원 티켓 목록 형식이 올바르지 않습니다.",
        "The support ticket list response is invalid.",
      ));
    };
    if (!reply.ok) {
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess(manual);
        return;
      }
      if (reply.status === 409) {
        blockListAccess(409, reply.code);
        return;
      }
      failList(errorText(reply.status, reply.code, ko));
      return;
    }
    const envelope = reply.data && typeof reply.data === "object" && !Array.isArray(reply.data)
      ? reply.data as Record<string, unknown>
      : null;
    if (!envelope || !Array.isArray(envelope.items)) {
      invalidList();
      return;
    }
    const parsed: StaffTicket[] = [];
    for (const entry of envelope.items) {
      const ticket = parseTicket(entry);
      if (!ticket) {
        invalidList();
        return;
      }
      parsed.push(ticket);
    }
    const hasServerCounts = envelope.counts !== undefined && envelope.counts !== null;
    const parsedCounts = hasServerCounts ? parseCounts(envelope.counts) : null;
    if (hasServerCounts && !parsedCounts) {
      invalidList();
      return;
    }
    const parsedNext = parseCursor(envelope.next);
    if (!parsedNext.ok) {
      invalidList();
      return;
    }
    const parsedTargets = parseTargets(envelope.targets, session.principal.id);
    if (!parsedTargets) {
      invalidList();
      return;
    }
    if (isSensitiveHidden()) {
      if (silent) {
        pendingSilentReloadRef.current = false;
      } else if (pendingRef.current === "list") {
        pendingRef.current = null;
        setPending(null);
      }
      applyHostStartAvailable(false);
      setItems([]);
      setTargets([]);
      setNextCursor(null);
      clearInvite();
      setHandoffTo({});
      return;
    }
    // Only an explicit confirmation for the invitation this request carried
    // keeps it visible; legacy (id-less) invites and unverified readbacks hide.
    if (inviteAtCall !== null && inviteRef.current === inviteAtCall
      && (requestedInvitationId === null || envelope.invitationActive !== true)) {
      clearInvite(inviteAtCall);
    }
    const loadedAt = Date.now();
    const visible = parsed
      .filter(ticket => !isExpiredLiveTicket(ticket, loadedAt)
        || hasHostLifecycleEvidence(ticket))
      .map(ticket => (isExpiredLiveTicket(ticket, loadedAt) ? toHostEvidence(ticket) : ticket));
    setNow(loadedAt);
    applyHostStartAvailable(envelope.hostStartAvailable);
    setItems(visible);
    setCounts(parsedCounts ?? localCounts(visible));
    setNextCursor(parsedNext.next);
    setTargets(parsedTargets);
    setHandoffTo(current => {
      const allowed = new Set(parsedTargets.map(target => target.id));
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(next)) {
        if (next[key] && !allowed.has(next[key])) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
    listBlockedRef.current = false;
    setListBlocked(false);
    setListState("ready");
    setListError(null);
    setHidden(false);
    setAuthorityBlock(null);
    sessionLostNotifiedRef.current = false;
    } finally {
      if (silent && silentLoadTokenRef.current === silentToken && pendingSilentReloadRef.current) {
        pendingSilentReloadRef.current = false;
        if (aliveRef.current && scopeKeyRef.current === scopeAtCall
          && !isSensitiveHidden() && !mutationActive.current && !pendingRef.current
          && !listBlockedRef.current) {
          void loadList({ preserveActionError: true, silent: true });
        }
      }
    }
  }, [applyHostStartAvailable, blockListAccess, cancelSilentLoad, clearInvite, denyAccess, failList, isSensitiveHidden, ko, loseAccess, request, session.principal.id, settleStaleInviteReadback, stopSilentTimer]);

  const revalidateAfterQualityMissing = useCallback((ticket: StaffTicket) => {
    degradeToHostEvidence();
    const key = `${scopeKeyRef.current}\u0000${ticket.id}\u0000${ticket.version}`;
    if (qualityRevalidatedRef.current.has(key)) return;
    qualityRevalidatedRef.current.add(key);
    if (pendingRef.current && pendingRef.current !== "list" && !mutationActive.current) return;
    void loadList({ preserveActionError: true });
  }, [degradeToHostEvidence, loadList]);

  // Clear the "start pending" notice as soon as the scoped ticket no longer
  // matches the exact ticket/version/status that produced it.
  useEffect(() => {
    setStatusNote(current => {
      const notice = current?.pendingStart;
      if (!notice) return current;
      const latest = items.find(item => item.id === notice.ticketId);
      if (!latest) return null;
      if (latest.version !== notice.version
        || latest.state !== notice.state
        || latest.ownerId !== notice.ownerId
        || latest.consentState !== notice.consentState) {
        return null;
      }
      if (!isPendingHostState(notice.hostState) || !isPendingHostState(latest.hostState)) {
        return null;
      }
      return current;
    });
  }, [items]);

  const reloadAfterMutation = useCallback(async (preserveActionError: boolean) => {
    if (isSensitiveHidden()) {
      deferredList.current = false;
      pendingRef.current = null;
      setPending(null);
      setItems([]);
      setTargets([]);
      setNextCursor(null);
      clearInvite();
      setHandoffTo({});
      if (preserveActionError) preserveErrorOnReturnRef.current = true;
      return;
    }
    await loadList({ preserveActionError });
  }, [clearInvite, isSensitiveHidden, loadList]);

  // Re-render when an invitation, support code, or active ticket expires so gating stays accurate.
  useEffect(() => {
    const current = Date.now();
    if (invite !== null && Number.isFinite(invite.expiresAt)
      && invite.expiresAt <= current) {
      clearInvite(invite);
    }
    let next = Number.POSITIVE_INFINITY;
    if (invite !== null && Number.isFinite(invite.expiresAt)
      && invite.expiresAt > current && invite.expiresAt < next) {
      next = invite.expiresAt;
    }
    for (const item of items) {
      if (item.codeExpiresAt !== null && Number.isFinite(item.codeExpiresAt)
        && item.codeExpiresAt > current && item.codeExpiresAt < next) {
        next = item.codeExpiresAt;
      }
      if (ACTIVE_STATES.includes(item.state) && Number.isFinite(item.expiresAt)
        && item.expiresAt > current && item.expiresAt < next) {
        next = item.expiresAt;
      }
    }
    if (!Number.isFinite(next)) return;
    const delay = Math.min(Math.max(next - Date.now(), 0), 2_147_483_647);
    const timer = window.setTimeout(() => {
      const at = Date.now();
      setNow(at);
      const inviteExpired = invite !== null && Number.isFinite(invite.expiresAt)
        && invite.expiresAt <= at;
      if (inviteExpired) clearInvite(invite);
      const ticketExpired = items.some(item => isExpiredLiveTicket(item, at));
      if (ticketExpired) {
        setItems(currentItems => currentItems
          .filter(item => !isExpiredLiveTicket(item, at) || hasHostLifecycleEvidence(item))
          .map(item => (isExpiredLiveTicket(item, at) ? toHostEvidence(item) : item)));
      }
      const consentExpired = items.some(item => ACTIVE_STATES.includes(item.state)
        && item.consentState === "granted" && isConsentExpired(item, at));
      if (!ticketExpired && !consentExpired) return;
      if (!pendingRef.current && !mutationActive.current && !silentLoadActiveRef.current) {
        void loadList({ preserveActionError: false });
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [clearInvite, invite, items, loadList, now]);

  const runList = useCallback(async (manual = false) => {
    if (pendingRef.current) return;
    await loadList({ preserveActionError: false, manual });
  }, [loadList]);

  useEffect(() => {
    if (capability !== "enabled") return;
    void runList(false);
  }, [capability, runList]);

  function changeFilter(next: TicketFilter) {
    if (next === filter || listBlockedRef.current) return;
    filterRef.current = next;
    cursorRef.current = undefined;
    setFilter(next);
    setCursorStack([]);
    setNextCursor(null);
    setItems([]);
    setListState("loading");
    setListError(null);
    void loadList({ preserveActionError: false, state: next, cursor: undefined });
  }

  function goNextPage() {
    if (!nextCursor || pendingRef.current || listBlockedRef.current) return;
    const currentCursor = cursorRef.current;
    const newStack = [...cursorStack, currentCursor];
    cursorRef.current = nextCursor;
    setCursorStack(newStack);
    setItems([]);
    setNextCursor(null);
    setListState("loading");
    setListError(null);
    void loadList({ preserveActionError: false, state: filterRef.current, cursor: nextCursor });
  }

  function goPrevPage() {
    if (cursorStack.length === 0 || pendingRef.current || listBlockedRef.current) return;
    const target = cursorStack[cursorStack.length - 1];
    const newStack = cursorStack.slice(0, -1);
    cursorRef.current = target;
    setCursorStack(newStack);
    setItems([]);
    setNextCursor(null);
    setListState("loading");
    setListError(null);
    void loadList({ preserveActionError: false, state: filterRef.current, cursor: target });
  }

  // Hide sensitive state when the page is backgrounded; reload from the server
  // on return or focus. Never replay a pending mutation.
  useEffect(() => {
    if (capability !== "enabled" || hidden || authorityBlock !== null) return;
    const clearSensitive = () => {
      cancelSilentLoad();
      applyHostStartAvailable(false);
      if (mutationActive.current) {
        deferredList.current = true;
        setItems([]);
        setTargets([]);
        setNextCursor(null);
        clearInvite();
        setHandoffTo({});
        return;
      }
      seqRef.current += 1;
      pendingRef.current = null;
      setItems([]);
      setTargets([]);
      setNextCursor(null);
      clearInvite();
      setHandoffTo({});
      setPending(null);
    };
    const handleHide = () => {
      clearSensitive();
    };
    const handleReturn = () => {
      const preserveActionError = preserveErrorOnReturnRef.current;
      preserveErrorOnReturnRef.current = false;
      clearSensitive();
      void loadList({ preserveActionError });
    };
    const handleVisibility = () => {
      if (document.hidden) {
        handleHide();
      } else {
        blurredRef.current = false;
        pageHiddenRef.current = false;
        handleReturn();
      }
    };
    const handlePageHide = () => {
      pageHiddenRef.current = true;
      handleHide();
    };
    const handlePageShow = () => {
      pageHiddenRef.current = false;
      blurredRef.current = false;
      handleReturn();
    };
    const handleBlur = () => {
      blurredRef.current = true;
      handleHide();
    };
    const handleFocus = () => {
      blurredRef.current = false;
      pageHiddenRef.current = false;
      handleReturn();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
    };
  }, [applyHostStartAvailable, authorityBlock, cancelSilentLoad, capability, clearInvite, hidden, loadList]);

  useEffect(() => {
    if (capability !== "enabled" || hidden || authorityBlock !== null) return;
    const timer = window.setInterval(() => {
      if (isSensitiveHidden() || pendingRef.current || mutationActive.current || silentLoadActiveRef.current) return;
      void loadList({ preserveActionError: true, silent: true });
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [authorityBlock, capability, hidden, isSensitiveHidden, loadList]);

  async function inviteAgent() {
    if (pendingRef.current || listBlockedRef.current) return;
    cancelSilentLoad();
    const seq = ++seqRef.current;
    const scopeAtCall = scopeKeyRef.current;
    pendingRef.current = "invite";
    setPending("invite");
    setActionError(null);
    setStatusNote(null);
    mutationActive.current = true;
    const reply = await request({ action: "invite" });
    if (!aliveRef.current || scopeKeyRef.current !== scopeAtCall) return;
    if (seq !== seqRef.current) {
      if (reply.ok) return;
      if (reply.aborted) return;
      if (reply.status === 401) loseAccess();
      else if (reply.status === 403) denyAccess();
      else if (reply.status === 409) blockListAccess(409, reply.code);
      return;
    }
    if (reply.aborted) {
      mutationActive.current = false;
      if (pendingRef.current === "invite") {
        deferredList.current = false;
        pendingRef.current = null;
        setPending(null);
      }
      return;
    }
    mutationActive.current = false;
    const needsList = deferredList.current || isSensitiveHidden();
    deferredList.current = false;
    if (!reply.ok) {
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess();
        return;
      }
      if (reply.status === 409) {
        blockListAccess(409, reply.code);
        return;
      }
      clearInvite();
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code, ko) });
      if (needsList) {
        await reloadAfterMutation(true);
      } else if (pendingRef.current === "invite") {
        pendingRef.current = null;
        setPending(null);
      }
      return;
    }
    const envelope = reply.data && typeof reply.data === "object"
      ? reply.data as { agentCode?: unknown; expiresAt?: unknown; invitationId?: unknown }
      : null;
    const issuedAt = Date.now();
    const rawInvitationId = envelope?.invitationId;
    // Absent invitationId means a legacy reply; present values must be a
    // canonical lowercase UUIDv4 distinct from the code, never synthesized.
    const invitationId = rawInvitationId === undefined
      ? null
      : typeof rawInvitationId === "string"
        && CANONICAL_UUID_V4.test(rawInvitationId)
        && rawInvitationId !== envelope?.agentCode
        ? rawInvitationId
        : undefined;
    if (!envelope || typeof envelope.agentCode !== "string"
      || envelope.agentCode.length !== 6
      || !INVITATION_AGENT_CODE.test(envelope.agentCode)
      || typeof envelope.expiresAt !== "number" || !Number.isFinite(envelope.expiresAt)
      || envelope.expiresAt <= issuedAt
      || invitationId === undefined) {
      clearInvite();
      setActionError({
        code: "invalid-response",
        text: tr(
          ko,
          "초대 코드 응답 형식이 올바르지 않습니다. · invalid invite response",
          "초대 코드 응답 형식이 올바르지 않습니다.",
          "The invitation response is invalid.",
        ),
      });
      if (needsList) {
        await reloadAfterMutation(true);
      } else if (pendingRef.current === "invite") {
        pendingRef.current = null;
        setPending(null);
      }
      return;
    }
    const issued: IssuedInvite = { agentCode: envelope.agentCode, expiresAt: envelope.expiresAt, invitationId };
    if (pendingRef.current === "invite") {
      pendingRef.current = null;
      setPending(null);
    }
    if (isSensitiveHidden()) {
      clearInvite();
      setItems([]);
      setTargets([]);
      setNextCursor(null);
      setHandoffTo({});
      return;
    }
    inviteRef.current = issued;
    setInvite(issued);
    setStatusNote({
      text: tr(
        ko,
        "에이전트 초대 코드를 발급했습니다. · invitation issued",
        "에이전트 초대 코드를 발급했습니다.",
        "Agent invitation code issued.",
      ),
    });
    await loadList({ preserveActionError: true, silent: true, supersedeSilent: true });
  }

  async function mutate(ticket: StaffTicket, action: TicketAction, extra?: Record<string, unknown>) {
    if (pendingRef.current || listBlockedRef.current) return;
    if (action === "start" && hostStartAvailableRef.current !== true) {
      setStatusNote(null);
      setActionError({ code: "host-unavailable", text: errorText(503, "host-unavailable", ko) });
      return;
    }
    cancelSilentLoad();
    const key = `${action}:${ticket.id}`;
    const seq = ++seqRef.current;
    const scopeAtCall = scopeKeyRef.current;
    pendingRef.current = key;
    setPending(key);
    setActionError(null);
    setStatusNote(null);
    mutationActive.current = true;
    const reply = await request({ action, id: ticket.id, version: ticket.version, ...extra });
    if (!aliveRef.current || scopeKeyRef.current !== scopeAtCall) return;
    if (seq !== seqRef.current) {
      if (reply.ok) return;
      if (reply.aborted) return;
      if (reply.status === 401) loseAccess();
      else if (reply.status === 403) denyAccess();
      else if (reply.status === 409) blockListAccess(409, reply.code);
      else if (reply.status === 503 && reply.code === "host-unavailable") applyHostStartAvailable(false);
      return;
    }
    if (reply.aborted) {
      mutationActive.current = false;
      if (pendingRef.current === key) {
        deferredList.current = false;
        pendingRef.current = null;
        setPending(null);
      }
      return;
    }
    mutationActive.current = false;
    const needsList = deferredList.current || isSensitiveHidden();
    deferredList.current = false;
    if (!reply.ok) {
      if (reply.status === 401) {
        loseAccess();
        return;
      }
      if (reply.status === 403) {
        denyAccess();
        return;
      }
      if (reply.status === 409 && reply.code === "conflict") {
        setActionError({ code: "conflict", text: errorText(409, "conflict", ko) });
        degradeToHostEvidence();
        await reloadAfterMutation(true);
        return;
      }
      if (reply.status === 409) {
        blockListAccess(409, reply.code);
        return;
      }
      if (reply.status === 503 && reply.code === "host-unavailable") {
        applyHostStartAvailable(false);
      }
      setActionError({ code: reply.code, text: errorText(reply.status, reply.code, ko) });
      degradeToHostEvidence();
      await reloadAfterMutation(true);
      return;
    }
    if (needsList) {
      setItems([]);
      if (!isSensitiveHidden()) {
        await loadList({ preserveActionError: false });
      } else {
        applyHostStartAvailable(false);
        setTargets([]);
        setNextCursor(null);
        clearInvite();
        setHandoffTo({});
        if (pendingRef.current === key) {
          pendingRef.current = null;
          setPending(null);
        }
      }
      return;
    }
    const envelope = reply.data && typeof reply.data === "object" && !Array.isArray(reply.data)
      ? reply.data as { ticket?: unknown }
      : null;
    const updated = envelope ? parseTicket(envelope.ticket, ticket) : null;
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
      degradeToHostEvidence();
      await reloadAfterMutation(true);
      return;
    }
    if (pendingRef.current === key) {
      pendingRef.current = null;
      setPending(null);
    }
    // Handoff always invalidates the previous customer consent; the new
    // assignee needs a fresh explicit customer confirmation. Keep the reported
    // host lifecycle (for example a pending stop) visible until proven otherwise.
    const saved: StaffTicket = action === "handoff"
      ? {
        ...updated,
        consentState: "none",
        permissions: null,
      }
      : updated;
    setItems(current => current.map(item => (item.id === saved.id ? saved : item)));
    if (action === "start") {
      setStatusNote({
        text: localized(
          saved.hostState === "connected" ? ACTION_DONE.start : START_WAITING_HOST,
          ko,
        ),
        pendingStart: saved.hostState === "connected" ? undefined : {
          ticketId: saved.id,
          version: saved.version,
          state: saved.state,
          hostState: saved.hostState,
          ownerId: saved.ownerId,
          consentState: saved.consentState,
        },
      });
    } else {
      setStatusNote({ text: localized(ACTION_DONE[action], ko) });
    }
    if (action === "handoff") {
      setHandoffTo(current => {
        if (!(ticket.id in current)) return current;
        const next = { ...current };
        delete next[ticket.id];
        return next;
      });
    }
    if (!isSensitiveHidden()) {
      void loadList({ preserveActionError: true, silent: true, supersedeSilent: true });
    }
  }

  function handoff(ticket: StaffTicket) {
    if (pendingRef.current || listBlockedRef.current) return;
    const selected = (handoffTo[ticket.id] ?? "").trim();
    const target = targets.find(entry => entry.id === selected && entry.id !== session.principal.id);
    if (!selected || !target) {
      setStatusNote(null);
      setActionError({
        code: "handoff-target-required",
        text: localized(HANDOFF_TARGET_REQUIRED, ko),
      });
      return;
    }
    void mutate(ticket, "handoff", { to: target.id });
  }

  function startTicket(ticket: StaffTicket) {
    if (pendingRef.current || listBlockedRef.current) return;
    const at = Date.now();
    setNow(at);
    if (hostStartAvailableRef.current !== true) {
      setStatusNote(null);
      setActionError({ code: "host-unavailable", text: errorText(503, "host-unavailable", ko) });
      return;
    }
    if (!canStartTicket(ticket, session.principal.id, at)) {
      setStatusNote(null);
      setActionError({ code: "start-not-ready", text: localized(START_NOT_READY, ko) });
      return;
    }
    void mutate(ticket, "start");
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
  const selectedFilterLabel = filterLabel(filter);
  const selectedFilterTotal = counts ? counts[filter] : shownItems.length;
  const busy = pending !== null;
  const listBusy = listState === "idle" || listState === "loading";
  const showPager = nextCursor !== null || cursorStack.length > 0;
  const liveInvite = !listBlocked && invite !== null
    && Number.isFinite(invite.expiresAt)
    && invite.expiresAt > Math.max(now, Date.now())
    ? invite
    : null;

  const renderRow = (ticket: StaffTicket) => {
    const rowProps: TicketRowProps = {
      ticket,
      isOwner: ticket.ownerId !== null && ticket.ownerId === principalId,
      hostStartAvailable,
      pending,
      handoffTo: handoffTo[ticket.id] ?? "",
      targets,
      onHandoffToChange: value => {
        if (!listBlockedRef.current) setHandoffTo(current => ({ ...current, [ticket.id]: value }));
      },
      onClaim: () => { void mutate(ticket, "claim"); },
      onStart: () => startTicket(ticket),
      onHandoff: () => handoff(ticket),
      onClose: () => { void mutate(ticket, "close"); },
      session,
      onQualityDenied: status => {
        if (!aliveRef.current || scopeKeyRef.current !== scopeKey) return;
        if (status === 403) denyAccess();
        else if (status === 404) revalidateAfterQualityMissing(ticket);
        else loseAccess();
      },
      ko,
      now,
    };
    return redesigned
      ? <TicketRowNext key={ticket.id} {...rowProps} />
      : <TicketRow key={ticket.id} {...rowProps} />;
  };

  const waitingCount = counts ? counts.waiting : null;
  const activeCount = counts ? counts.active : null;
  const pendingStopCount = items.filter(item => item.hostState === "stopping").length;
  const showFilters = redesigned && !listBlocked && listState !== "error";
  const outboundArrow = (
    <svg className="support-tickets__arrow" width="12" height="12" viewBox="0 0 12 12"
      fill="none" aria-hidden="true" focusable="false">
      <path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4" stroke="currentColor" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );

  return (
    <section className={redesigned ? "support-tickets support-tickets--next" : "support-tickets"}
      data-testid="support-tickets" aria-labelledby={headingId}
      lang={ko === false ? "en" : "ko"}>
      {redesigned ? (
        <header className="support-tickets__masthead">
          <div className="support-tickets__intro">
            <h2 id={headingId}>{ko ? "고객지원" : "Customer support"}</h2>
            <p>
              {ko
                ? "고객의 원격지원 요청을 확인하고 담당자를 배정합니다. 티켓은 실제 원격 제어 권한을 직접 부여하지 않습니다."
                : "Review customer remote support requests and assign an agent. Tickets do not grant remote device control by themselves."}
            </p>
          </div>
          <div className="support-tickets__toolbar" role="group"
            aria-label={ko ? "고객지원 도구" : "Customer support tools"}>
            <a className="support-tickets__link support-tickets__link--primary"
              data-testid="ticket-portal-support" href="/support/">
              <span>{ko ? "지원 포털" : "Support portal"}</span>
              {outboundArrow}
            </a>
            <a className="support-tickets__link" data-testid="ticket-portal-customer" href="/customer/">
              <span>{ko ? "고객 앱" : "Customer app"}</span>
              {outboundArrow}
            </a>
            <button type="button" className="org-button support-tickets__refresh" data-testid="ticket-refresh"
              disabled={busy}
              aria-label={ko ? "지원 티켓 목록 새로고침" : "Refresh support ticket list"}
              onClick={() => { void runList(true); }}>
              {pending === "list"
                ? (ko ? "새로고침 중…" : "Refreshing…")
                : (ko ? "새로고침" : "Refresh")}
            </button>
          </div>
        </header>
      ) : (
        <header className="support-tickets__header">
          <div className="support-tickets__intro">
            <h2 id={headingId}>
              <>지원 티켓 <span className="support-tickets__en" lang="en">Support tickets</span></>
            </h2>
            <p>
              이 사이트의 고객 지원 요청을 확인하고 배정합니다. 티켓은 실제 원격 기기 제어 권한을 부여하지 않습니다.
            </p>
          </div>
          <div className="support-tickets__toolbar" role="group" aria-label="지원 티켓 도구">
            <a className="support-tickets__portal-link" data-testid="ticket-portal-support" href="/support/">
              지원 포털 · Support portal
            </a>
            <a className="support-tickets__portal-link" data-testid="ticket-portal-customer" href="/customer/">
              고객 포털 · Customer portal
            </a>
            <button type="button" className="org-button" data-testid="ticket-invite" disabled={busy || listBlocked}
              aria-label="에이전트 초대 코드 발급"
              onClick={() => { void inviteAgent(); }}>
              {pending === "invite" ? "초대 코드 발급 중…" : "에이전트 초대 코드 발급"}
            </button>
            <button type="button" className="org-button" data-testid="ticket-refresh" disabled={busy}
              aria-label="지원 티켓 목록 새로고침"
              onClick={() => { void runList(true); }}>
              {pending === "list" ? "새로고침 중…" : "목록 새로고침"}
            </button>
          </div>
        </header>
      )}

      {redesigned && (
        <>
          <hr className="support-tickets__divider" />
          <div className="support-tickets__summary">
            <section className="support-tickets__tile support-tickets__tile--invite"
              aria-labelledby={`${headingId}-invite`}>
              <div className="support-tickets__tile-head">
                <div className="support-tickets__tile-copy">
                  <h3 id={`${headingId}-invite`} className="support-tickets__tile-title">
                    {ko ? "에이전트 초대" : "Agent invitation"}
                  </h3>
                  <p className="support-tickets__tile-note">
                    {ko
                      ? "직원만 필요할 때 1회용 초대 코드를 발급합니다."
                      : "Staff issue a one-time invitation code only when needed."}
                  </p>
                </div>
                <button type="button" className="org-button support-tickets__invite-button"
                  data-testid="ticket-invite" disabled={busy || listBlocked}
                  aria-label={ko ? "에이전트 초대 코드 발급" : "Issue agent invitation code"}
                  onClick={() => { void inviteAgent(); }}>
                  {pending === "invite"
                    ? (ko ? "초대 코드 발급 중…" : "Issuing invitation code…")
                    : (ko ? "초대 코드 발급" : "Issue invitation code")}
                </button>
              </div>
              {liveInvite ? (
                <div className="support-tickets__invite support-tickets__invite--inline"
                  data-testid="ticket-invite-result">
                  <p className="support-tickets__invite-title">
                    {ko ? "에이전트 초대 코드" : "Agent invitation code"}
                  </p>
                  <output className="support-tickets__agent-code" data-testid="ticket-agent-code">
                    {liveInvite.agentCode}
                  </output>
                  <p className="support-tickets__hint">
                    {ko
                      ? `1회용 코드 · ${formatTime(liveInvite.expiresAt, ko)}까지 유효`
                      : `One-time code · valid until ${formatTime(liveInvite.expiresAt, ko)}`}
                  </p>
                </div>
              ) : (
                <p className="support-tickets__hint">
                  {ko
                    ? "발급할 때만 생성되며, 만료 시각이 함께 표시됩니다."
                    : "Generated on demand; the expiry time is shown when issued."}
                </p>
              )}
            </section>
            <section className="support-tickets__tile support-tickets__tile--stats"
              aria-label={ko ? "지원 현황" : "Support overview"}>
              <div className="support-tickets__stat">
                <span className="support-tickets__stat-label">{ko ? "접수 대기" : "Waiting"}</span>
                <strong className="support-tickets__stat-value">
                  {waitingCount === null ? "—" : waitingCount}
                </strong>
              </div>
              <div className="support-tickets__stat">
                <span className="support-tickets__stat-label">{ko ? "진행 중" : "Active"}</span>
                <strong className="support-tickets__stat-value">
                  {activeCount === null ? "—" : activeCount}
                </strong>
              </div>
              {pendingStopCount > 0 && (
                <p className="support-tickets__pending-stop" role="status">
                  {localized(STOP_PENDING_LABEL, ko)}: {pendingStopCount}
                </p>
              )}
            </section>
          </div>
        </>
      )}

      {ko === undefined && liveInvite && (
        <div className="support-tickets__invite" data-testid="ticket-invite-result">
          <p className="support-tickets__invite-title">
            <>에이전트 초대 코드 <span className="support-tickets__en" lang="en">Agent invitation code</span></>
          </p>
          <output className="support-tickets__agent-code" data-testid="ticket-agent-code">{liveInvite.agentCode}</output>
          <p className="support-tickets__hint">
            {`6자리 코드 · ${formatTime(liveInvite.expiresAt, ko)}까지 유효`}
          </p>
        </div>
      )}

      {actionError && (
        <p className="support-tickets__alert" role="alert" data-testid="ticket-error" data-code={actionError.code}>
          {actionError.text}
        </p>
      )}
      {statusNote && (
        <p className="support-tickets__note" role="status" data-testid="ticket-status">{statusNote.text}</p>
      )}

      {listState === "error" && (
        <p className="support-tickets__alert" role="alert" data-testid="ticket-list-error">
          {listError ?? (ko === false
            ? "Could not load the support ticket list."
            : "지원 티켓 목록을 불러오지 못했습니다.")}{" "}
          <button type="button" className="org-button" data-testid="ticket-retry" disabled={busy}
            onClick={() => { void runList(true); }}>
            {tr(ko, "다시 불러오기", "다시 불러오기", "Retry")}
          </button>
        </p>
      )}

      {showFilters && <hr className="support-tickets__divider" />}

      {showFilters && (
        <div className="support-tickets__requests-head">
          <div className="support-tickets__list-head">
            <h3>{ko ? "접수된 고객 원격지원 요청" : "Incoming customer remote support requests"}</h3>
            <span className="support-tickets__count">
              {ko ? `${selectedFilterTotal}건` : `${selectedFilterTotal}`}
            </span>
          </div>
          <div className="rc-ticket-filters support-tickets__filters" role="group"
            aria-label={ko ? "지원 티켓 상태 필터" : "Support ticket status filter"}>
            {FILTERS.map(id => {
              const label = filterLabel(id);
              return (
                <button key={id} type="button" className="rc-ticket-filters__tab"
                  data-filter={id} aria-pressed={filter === id} disabled={busy || listBlocked}
                  onClick={() => changeFilter(id)}>
                  {ko ? label.ko : label.en}
                  {counts !== null && <span className="rc-ticket-filters__count">{counts[id]}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {items.length === 0 && listState !== "error" && (
        <p className="support-tickets__empty" role="status">
          {listBusy
            ? tr(ko, "지원 티켓을 불러오는 중입니다. · loading", "지원 티켓을 불러오는 중입니다.", "Loading support tickets…")
            : redesigned && filter !== "all"
              ? (ko ? "이 필터에 표시할 지원 티켓이 없습니다." : "No support tickets in this filter.")
              : tr(ko, "표시할 지원 티켓이 없습니다. · no tickets", "표시할 지원 티켓이 없습니다.", "No support tickets to show.")}
        </p>
      )}

      {redesigned && listState === "ready" && items.length > 0 && shownItems.length === 0 && (
        <p className="support-tickets__empty" role="status">
          {ko ? "이 필터에 표시할 지원 티켓이 없습니다." : "No support tickets in this filter."}
        </p>
      )}

      {redesigned && shownItems.length > 0 && (
        <div className="support-tickets__group support-tickets__group--next">
          <ul className="support-tickets__rows support-tickets__rows--next" role="list"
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

      {showPager && (
        <nav className="support-tickets__pager" data-testid="ticket-pager"
          aria-label={tr(ko, "지원 티켓 페이지", "지원 티켓 페이지", "Support ticket pages")}>
          <button type="button" className="org-button" data-testid="ticket-prev-page"
            disabled={busy || listBlocked || cursorStack.length === 0}
            aria-label={localized(PREV_PAGE, ko)}
            onClick={goPrevPage}>
            ← {tr(ko, "이전", "이전", "Previous")}
          </button>
          <span className="support-tickets__page-indicator">
            {localized(PAGE_LABEL, ko)} {cursorStack.length + 1}
          </span>
          <button type="button" className="org-button" data-testid="ticket-next-page"
            disabled={busy || listBlocked || nextCursor === null}
            aria-label={localized(NEXT_PAGE, ko)}
            onClick={goNextPage}>
            {tr(ko, "다음", "다음", "Next")} →
          </button>
        </nav>
      )}
    </section>
  );
}

type TicketRowProps = {
  readonly ticket: StaffTicket;
  readonly isOwner: boolean;
  readonly hostStartAvailable: boolean;
  readonly pending: string | null;
  readonly handoffTo: string;
  readonly targets: readonly TicketTarget[];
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
  ticket, isOwner, hostStartAvailable, pending, handoffTo, targets, onHandoffToChange, onClaim, onStart,
  onHandoff, onClose, session, onQualityDenied, ko, now,
}: TicketRowProps) {
  const busy = pending !== null;
  const live = ticket.state === "assigned" || ticket.state === "active";
  const nowMs = Math.max(now, Date.now());
  const expiredLive = isExpiredLiveTicket(ticket, nowMs);
  const canClaim = !ticket.readOnlyHostEvidence && !expiredLive
    && ticket.state === "waiting" && ticket.ownerId === null;
  const hasCodeDeadline = isFutureTimestamp(ticket.codeExpiresAt, nowMs);
  const showNumericCode = hasCodeDeadline && ticket.code !== null && /^[0-9]{8}$/.test(ticket.code);
  const hostBusy = hostBlocksStart(ticket.hostState);
  const startReady = isStartEligible(ticket, session.principal.id, nowMs);
  const canHandoff = !ticket.readOnlyHostEvidence && !expiredLive && isOwner && live;
  const canClose = !ticket.readOnlyHostEvidence && !expiredLive && isOwner && live;
  const startPending = ticket.hostState === "starting";
  const hasActions = canClaim || startReady || canHandoff || canClose;
  const ticketLabel = tr(ko, `티켓 ${ticket.id}`, `티켓 ${ticket.id}`, `Ticket ${ticket.id}`);
  const eligibleTargets = targets.filter(target => target.id !== session.principal.id);
  const selectedTargetValid = eligibleTargets.some(target => target.id === handoffTo);
  const consentState: ConsentState = ticket.consentState === "granted"
    && isConsentExpired(ticket, nowMs) ? "expired" : ticket.consentState;
  const effectivePermissions = consentState === "granted" ? ticket.permissions : null;
  const granted = effectivePermissions
    ? PERMISSION_ROWS.filter(row => effectivePermissions[row.key] === true)
    : [];
  const working = (action: TicketAction) => pending === `${action}:${ticket.id}`;
  const topicLabel = TOPIC_LABELS[ticket.topic];
  const hostLabel = hostStateLabel(ticket);
  const showHostBadge = ticket.hostState !== "none" || ticket.state === "active";

  return (
    <li className="support-tickets__row" data-testid={`ticket-row-${ticket.id}`}
      data-state={ticket.state} data-topic={ticket.topic} data-owner={isOwner ? "self" : "other"}
      data-host-state={ticket.hostState} data-consent-state={consentState}>
      <div className="support-tickets__row-head">
        <strong className="support-tickets__topic">{topicLabel ? localized(topicLabel, ko) : ticket.topic}</strong>
        <span className={`support-tickets__state support-tickets__state--${ticket.state}`}>
          {localized(STATE_LABELS[ticket.state], ko)}
        </span>
        {showHostBadge && (
          <span className={`support-tickets__host support-tickets__host--${ticket.hostState}`}
            data-testid={`ticket-host-state-${ticket.id}`} data-host-state={ticket.hostState}>
            {localized(hostLabel, ko)}
          </span>
        )}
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
                {hasCodeDeadline && ticket.codeExpiresAt !== null ? (
                  <>
                    {showNumericCode && <code className="support-tickets__code">{ticket.code}</code>}
                    <span className="support-tickets__hint">
                      {showNumericCode
                        ? (ko === false
                          ? ` · valid until ${formatTime(ticket.codeExpiresAt, ko)}`
                          : ` · ${formatTime(ticket.codeExpiresAt, ko)}까지 유효`)
                        : (ko === false
                          ? `Valid until ${formatTime(ticket.codeExpiresAt, ko)}`
                          : `${formatTime(ticket.codeExpiresAt, ko)}까지 유효`)}
                    </span>
                  </>
                ) : (ko === false ? "No valid code" : "유효한 코드 없음")}
              </dd>
            </div>
            <div>
              <dt>{tr(ko, "호스트 상태", "호스트 상태", "Host status")}</dt>
              <dd>
                <span className={`support-tickets__host support-tickets__host--${ticket.hostState}`}
                  data-host-state={ticket.hostState}>
                  {localized(hostLabel, ko)}
                </span>
              </dd>
            </div>
            <div>
              <dt>{tr(ko, "호스트 확인 시각", "호스트 확인 시각", "Host updated")}</dt>
              <dd>{ticket.hostUpdatedAt !== null ? formatTime(ticket.hostUpdatedAt, ko) : "-"}</dd>
            </div>
          </dl>
          <div className="support-tickets__permissions">
            <p className="support-tickets__permissions-title">
              {ko === undefined ? (
                <>고객 동의 권한 <span className="support-tickets__en" lang="en">Consented permissions (information only)</span></>
              ) : ko ? "고객 동의 권한" : "Consented permissions (information only)"}
            </p>
            <p className="support-tickets__consent-line">
              <span className={`support-tickets__consent support-tickets__consent--${consentState}`}
                data-testid={`ticket-consent-state-${ticket.id}`} data-consent-state={consentState}>
                {localized(CONSENT_LABELS[consentState], ko)}
              </span>
            </p>
            {consentState === "granted" && (
              granted.length === 0 ? (
                <p className="support-tickets__permissions-none">
                  {tr(ko, "허용된 권한 없음 · no permissions granted", "허용된 권한 없음", "No permissions granted")}
                </p>
              ) : (
                <ul className="support-tickets__permission-list"
                  aria-label={tr(ko, "허용된 권한", "허용된 권한", "Granted permissions")}>
                  {granted.map(row => <li key={row.key}>{localized(row.label, ko)}</li>)}
                </ul>
              )
            )}
            <p className="support-tickets__hint">
              {tr(
                ko,
                "이 티켓은 원격 기기 제어를 직접 수행하지 않습니다. · no remote control is granted",
                "이 티켓은 원격 기기 제어를 직접 수행하지 않습니다.",
                "This ticket does not itself perform remote device control.",
              )}
            </p>
            <p className="support-tickets__hint">
              {localized(NO_HOST_EVIDENCE_HINT, ko)}
            </p>
          </div>
          {ticket.state === "active" && consentState === "granted" && (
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
          {startReady && (
            <>
              <button type="button" className="org-button" data-testid="ticket-start"
                disabled={busy || hostBusy || hostStartAvailable !== true}
                aria-busy={working("start") || startPending}
                data-pending={startPending ? "true" : undefined}
                aria-label={tr(ko, `${ticketLabel} 지원 시작`, `${ticketLabel} 지원 시작`, `${ticketLabel} start support`)}
                onClick={onStart}>
                {working("start")
                  ? tr(ko, "시작 중…", "시작 중…", "Starting…")
                  : startPending
                    ? localized(START_PENDING_LABEL, ko)
                    : tr(ko, "지원 시작 · Start", "지원 시작", "Start")}
              </button>
              {hostStartAvailable !== true && (
                <p className="support-tickets__host-unavailable" data-testid="ticket-host-unavailable">
                  {localized(HOST_UNAVAILABLE_HINT, ko)}
                </p>
              )}
            </>
          )}
          {canHandoff && (
            <div className="support-tickets__handoff">
              {eligibleTargets.length === 0 ? (
                <p className="support-tickets__hint" data-testid="ticket-no-targets">
                  {localized(NO_TARGETS, ko)}
                </p>
              ) : (
                <>
                  <label className="support-tickets__field">
                    {tr(ko, "인계 대상 담당자", "인계 대상 담당자", "Handoff target agent")}
                    <select className="support-tickets__select" data-testid="ticket-to"
                      value={selectedTargetValid ? handoffTo : ""} disabled={busy}
                      onChange={event => onHandoffToChange(event.target.value)}>
                      <option value="">{tr(ko, "담당자 선택", "담당자 선택", "Select an agent")}</option>
                      {eligibleTargets.map(target => (
                        <option key={target.id} value={target.id}>{target.label}</option>
                      ))}
                    </select>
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
                  <p className="support-tickets__hint support-tickets__handoff-hint">
                    {localized(HANDOFF_CLEARS_HINT, ko)}
                  </p>
                </>
              )}
            </div>
          )}
          {canClose && (
            <button type="button" className="org-button" data-testid="ticket-close"
              disabled={busy} aria-busy={working("close")}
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

function TicketRowNext({
  ticket, isOwner, hostStartAvailable, pending, handoffTo, targets, onHandoffToChange, onClaim, onStart,
  onHandoff, onClose, session, onQualityDenied, ko, now,
}: TicketRowProps) {
  const busy = pending !== null;
  const live = ticket.state === "assigned" || ticket.state === "active";
  const nowMs = Math.max(now, Date.now());
  const expiredLive = isExpiredLiveTicket(ticket, nowMs);
  const canClaim = !ticket.readOnlyHostEvidence && !expiredLive
    && ticket.state === "waiting" && ticket.ownerId === null;
  const hasCodeDeadline = isFutureTimestamp(ticket.codeExpiresAt, nowMs);
  const showNumericCode = hasCodeDeadline && ticket.code !== null && /^[0-9]{8}$/.test(ticket.code);
  const hostBusy = hostBlocksStart(ticket.hostState);
  const startReady = isStartEligible(ticket, session.principal.id, nowMs);
  const canHandoff = !ticket.readOnlyHostEvidence && !expiredLive && isOwner && live;
  const canClose = !ticket.readOnlyHostEvidence && !expiredLive && isOwner && live;
  const startPending = ticket.hostState === "starting";
  const hasActions = canClaim || startReady || canHandoff || canClose;
  const ticketLabel = ko ? `티켓 ${ticket.id}` : `Ticket ${ticket.id}`;
  const eligibleTargets = targets.filter(target => target.id !== session.principal.id);
  const selectedTargetValid = eligibleTargets.some(target => target.id === handoffTo);
  const consentState: ConsentState = ticket.consentState === "granted"
    && isConsentExpired(ticket, nowMs) ? "expired" : ticket.consentState;
  const effectivePermissions = consentState === "granted" ? ticket.permissions : null;
  const granted = effectivePermissions
    ? PERMISSION_ROWS.filter(row => effectivePermissions[row.key] === true)
    : [];
  const working = (action: TicketAction) => pending === `${action}:${ticket.id}`;
  const topicLabel = TOPIC_LABELS[ticket.topic];
  const fruitId = fruitIdFor(ticket.topic);
  const hostLabel = hostStateLabel(ticket);
  const showHostBadge = ticket.hostState !== "none" || ticket.state === "active";

  return (
    <li className="support-tickets__row support-tickets__row--next" data-testid={`ticket-row-${ticket.id}`}
      data-state={ticket.state} data-topic={ticket.topic} data-owner={isOwner ? "self" : "other"}
      data-host-state={ticket.hostState} data-consent-state={consentState}>
      <div className="support-tickets__row-layout">
        <div className="support-tickets__row-lead">
          <span className="support-tickets__fruit-box" aria-hidden="true">
            {fruitId
              ? <FruitIllustration fruit={fruitId} className="support-tickets__fruit-svg" />
              : <span className="support-tickets__fruit-fallback" />}
          </span>
          <div className="support-tickets__row-copy">
            <div className="support-tickets__row-head">
              <strong className="support-tickets__topic">
                {topicLabel ? localized(topicLabel, ko) : ticket.topic}
              </strong>
              <span className={`support-tickets__state support-tickets__state--${ticket.state}`}>
                {localized(STATE_LABELS[ticket.state], ko)}
              </span>
              {isOwner && (
                <span className="support-tickets__badge">{ko ? "내 담당" : "Mine"}</span>
              )}
            </div>
            <p className="support-tickets__row-sub">
              <span className="support-tickets__row-time">
                {ko ? "접수" : "Received"} {formatTime(ticket.createdAt, ko)}
              </span>
              {live && !expiredLive && (
                <span className="support-tickets__row-time">
                  {ko ? "만료" : "Expires"} {formatTime(ticket.expiresAt, ko)}
                </span>
              )}
            </p>
            {showHostBadge && (
              <p className="support-tickets__row-host-line">
                <span className={`support-tickets__host support-tickets__host--${ticket.hostState}`}
                  data-testid={`ticket-host-state-${ticket.id}`} data-host-state={ticket.hostState}>
                  {localized(hostLabel, ko)}
                </span>
              </p>
            )}
          </div>
        </div>

        {hasActions && (
          <div className="support-tickets__row-actions" role="group"
            aria-label={tr(ko, `${ticketLabel} 작업`, `${ticketLabel} 작업`, `${ticketLabel} actions`)}>
            {canClaim && (
              <button type="button" className="org-button support-tickets__action"
                data-testid="ticket-claim" disabled={busy}
                aria-label={ko ? `${ticketLabel} 담당 배정` : `${ticketLabel} claim`}
                onClick={onClaim}>
                {working("claim")
                  ? (ko ? "배정 중…" : "Claiming…")
                  : (ko ? "담당 배정" : "Claim")}
              </button>
            )}
            {startReady && (
              <>
                <button type="button" className="org-button support-tickets__action"
                  data-testid="ticket-start" disabled={busy || hostBusy || hostStartAvailable !== true}
                  aria-busy={working("start") || startPending}
                  data-pending={startPending ? "true" : undefined}
                  aria-label={ko ? `${ticketLabel} 지원 시작` : `${ticketLabel} start support`}
                  onClick={onStart}>
                  {working("start")
                    ? (ko ? "시작 중…" : "Starting…")
                    : startPending
                      ? localized(START_PENDING_LABEL, ko)
                      : (ko ? "지원 시작" : "Start")}
                </button>
                {hostStartAvailable !== true && (
                  <p className="support-tickets__host-unavailable" data-testid="ticket-host-unavailable">
                    {localized(HOST_UNAVAILABLE_HINT, ko)}
                  </p>
                )}
              </>
            )}
            {canHandoff && (
              <div className="support-tickets__handoff support-tickets__handoff--next">
                {eligibleTargets.length === 0 ? (
                  <p className="support-tickets__hint" data-testid="ticket-no-targets">
                    {localized(NO_TARGETS, ko)}
                  </p>
                ) : (
                  <>
                    <label className="support-tickets__field">
                      {ko ? "인계 대상" : "Handoff target"}
                      <select className="support-tickets__select" data-testid="ticket-to"
                        value={selectedTargetValid ? handoffTo : ""} disabled={busy}
                        onChange={event => onHandoffToChange(event.target.value)}>
                        <option value="">{ko ? "담당자 선택" : "Select an agent"}</option>
                        {eligibleTargets.map(target => (
                          <option key={target.id} value={target.id}>{target.label}</option>
                        ))}
                      </select>
                    </label>
                    <button type="button" className="org-button support-tickets__action"
                      data-testid="ticket-handoff" disabled={busy}
                      aria-label={tr(
                        ko,
                        `${ticketLabel} 다른 담당자에게 인계`,
                        `${ticketLabel} 다른 담당자에게 인계`,
                        `${ticketLabel} hand off to another agent`,
                      )}
                      onClick={onHandoff}>
                      {working("handoff")
                        ? (ko ? "인계 중…" : "Handing off…")
                        : (ko ? "인계" : "Hand off")}
                    </button>
                    <p className="support-tickets__hint support-tickets__handoff-hint">
                      {localized(HANDOFF_CLEARS_HINT, ko)}
                    </p>
                  </>
                )}
              </div>
            )}
            {canClose && (
              <button type="button" className="org-button support-tickets__action"
                data-testid="ticket-close" disabled={busy} aria-busy={working("close")}
                aria-label={ko ? `${ticketLabel} 종료` : `${ticketLabel} close`}
                onClick={onClose}>
                {working("close")
                  ? (ko ? "종료 중…" : "Closing…")
                  : (ko ? "티켓 종료" : "Close ticket")}
              </button>
            )}
          </div>
        )}
      </div>

      {isOwner && !expiredLive ? (
        <div className="support-tickets__owner-details" data-testid={`ticket-owner-details-${ticket.id}`}>
          <dl className="support-tickets__owner-grid">
            <div>
              <dt>{ko ? "고객 이름" : "Customer name"}</dt>
              <dd>{ticket.name.trim() ? ticket.name : "-"}</dd>
            </div>
            <div>
              <dt>{ko ? "고객 메모" : "Customer note"}</dt>
              <dd>{ticket.note.trim() ? ticket.note : "-"}</dd>
            </div>
            <div>
              <dt>{ko ? "지원 코드" : "Support code"}</dt>
              <dd>
                {hasCodeDeadline && ticket.codeExpiresAt !== null ? (
                  <>
                    {showNumericCode && <code className="support-tickets__code">{ticket.code}</code>}
                    <span className="support-tickets__hint">
                      {showNumericCode
                        ? (ko
                          ? ` · ${formatTime(ticket.codeExpiresAt, ko)}까지 유효`
                          : ` · valid until ${formatTime(ticket.codeExpiresAt, ko)}`)
                        : (ko
                          ? `${formatTime(ticket.codeExpiresAt, ko)}까지 유효`
                          : `Valid until ${formatTime(ticket.codeExpiresAt, ko)}`)}
                    </span>
                  </>
                ) : (ko ? "유효한 코드 없음" : "No valid code")}
              </dd>
            </div>
            <div>
              <dt>{ko ? "호스트 상태" : "Host status"}</dt>
              <dd>
                <span className={`support-tickets__host support-tickets__host--${ticket.hostState}`}
                  data-host-state={ticket.hostState}>
                  {localized(hostLabel, ko)}
                </span>
              </dd>
            </div>
            <div>
              <dt>{ko ? "호스트 확인 시각" : "Host updated"}</dt>
              <dd>{ticket.hostUpdatedAt !== null ? formatTime(ticket.hostUpdatedAt, ko) : "-"}</dd>
            </div>
          </dl>
          <div className="support-tickets__permissions">
            <p className="support-tickets__permissions-title">
              {ko ? "고객 동의 권한" : "Consented permissions (information only)"}
            </p>
            <p className="support-tickets__consent-line">
              <span className={`support-tickets__consent support-tickets__consent--${consentState}`}
                data-testid={`ticket-consent-state-${ticket.id}`} data-consent-state={consentState}>
                {localized(CONSENT_LABELS[consentState], ko)}
              </span>
            </p>
            {consentState === "granted" && (
              granted.length === 0 ? (
                <p className="support-tickets__permissions-none">
                  {ko ? "허용된 권한 없음" : "No permissions granted"}
                </p>
              ) : (
                <ul className="support-tickets__permission-list"
                  aria-label={ko ? "허용된 권한" : "Granted permissions"}>
                  {granted.map(row => <li key={row.key}>{localized(row.label, ko)}</li>)}
                </ul>
              )
            )}
            <p className="support-tickets__hint">
              {ko
                ? "이 티켓은 원격 기기 제어를 직접 수행하지 않습니다."
                : "This ticket does not itself perform remote device control."}
            </p>
            <p className="support-tickets__hint">{localized(NO_HOST_EVIDENCE_HINT, ko)}</p>
          </div>
          {ticket.state === "active" && consentState === "granted" && (
            <LiveTicketQuality session={session} ticket={ticket} onDenied={onQualityDenied} ko={ko} />
          )}
          <details className="support-tickets__refs">
            <summary>{ko ? "참조 정보" : "Reference details"}</summary>
            <dl className="support-tickets__refs-grid">
              <div>
                <dt>{ko ? "티켓 ID" : "Ticket ID"}</dt>
                <dd className="support-tickets__mono">{ticket.id}</dd>
              </div>
              <div>
                <dt>{ko ? "버전" : "Version"}</dt>
                <dd>{ticket.version}</dd>
              </div>
              <div>
                <dt>{ko ? "접수 시각" : "Created"}</dt>
                <dd>{formatTime(ticket.createdAt, ko)}</dd>
              </div>
              <div>
                <dt>{ko ? "만료 시각" : "Expires"}</dt>
                <dd>{formatTime(ticket.expiresAt, ko)}</dd>
              </div>
            </dl>
          </details>
        </div>
      ) : !isOwner ? (
        <p className="support-tickets__restricted">
          {ko
            ? "고객 정보·지원 코드·권한은 담당자에게만 표시됩니다."
            : "Customer details, support code, and permissions are shown to the assignee only."}
        </p>
      ) : null}
    </li>
  );
}
