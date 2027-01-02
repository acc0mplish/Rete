import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { FruitIllustration } from "./FruitIllustrations.tsx";
import { portalLink } from "../lib/portalHandoff.ts";
import { brandDisplayName, brandIconSrc } from "../lib/branding.ts";
import { FALLBACK_PRODUCT_NAME } from "../lib/app-info.ts";
import {
  beginCustomerRequest,
  cancelCustomerRequest,
  changeCustomerTopic,
  CUSTOMER_CONSENT_LIFETIME_MS,
  CUSTOMER_PERMISSION_KEYS,
  createCustomerConsentState,
  expireCustomerConsent,
  invalidateCustomerConsent,
  isCustomerRequestExpired,
  toggleCustomerPermission,
  type CustomerConsentRequest,
  type CustomerConsentState,
  type CustomerPermissionKey,
  type CustomerPermissions,
} from "./customerConsent.ts";
import {
  available as supportAvailable,
  clearKey as clearSupportKey,
  ensureKey as ensureSupportKey,
  forgetHostStop,
  readHostStopId,
  readKey as readSupportKey,
  rememberHostStop,
  ticket as sendSupportTicket,
  type ConsentState,
  type HostState,
  type Permissions as SupportPermissions,
  type Ticket as SupportTicket,
} from "../lib/supportTicket.ts";
import {
  acceptTicketTransition,
  canIssueConsent,
  classifyTicketReply,
  displayedConsentState,
  hasOwner,
  hasUnconfirmedHostStop,
  hostStopEvidenceOnReset,
  hostStopStorageChange,
  hydrateHostStopEvidence,
  isAcceptedGrant,
  isConsentActive,
  isCustomerTopic,
  isHostPendingState,
  isTerminalTicketState,
  nextHostStopEvidence,
  ownerTransition,
  requiresHostStopOnCancel,
  sameTicketSnapshot,
  shouldSendRevoke,
  type HostStopEvidence,
  type TicketApplyOptions,
} from "./ticketLifecycle.ts";

const BRAND_NAME = brandDisplayName(FALLBACK_PRODUCT_NAME);

type Lang = "ko" | "en";
type Theme = "dark" | "light";
type FruitId = "apple" | "banana" | "peach" | "grape" | "pineapple";
type PermissionKey = CustomerPermissionKey;
type RequestNotice = "expired" | "cancelled" | "changed" | null;
type SupportTicketState = SupportTicket["state"];

const FRUIT_IDS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PERMISSION_KEYS = CUSTOMER_PERMISSION_KEYS;
const MUTATION_TIMEOUT_MS = 12000;
const LOOKUP_TIMEOUT_MS = 8000;

type PendingCreatePayload = {
  action: "create";
  key: string;
  topic: string;
  name: string;
  note: string;
  agentCode: string;
};

type PendingCreate = {
  key: string;
  payload: PendingCreatePayload;
  generation: number;
};

function isAbortedError(error: unknown): boolean {
  return (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "aborted"
  );
}

function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
}

function toSupportPermissions(permissions: CustomerPermissions): SupportPermissions {
  return {
    allowViewScreen: permissions.allowViewScreen,
    allowMouseKeyboard: permissions.allowMouseKeyboard,
    allowFileClipboard: permissions.allowFileClipboard,
    enablePrivacyScreen: permissions.enablePrivacyScreen,
  };
}

function formatRemaining(ms: number, lang: Lang): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (lang === "ko") {
    if (hours > 0) return `${hours}시간 ${minutes}분`;
    if (minutes > 0) return `${minutes}분 ${seconds}초`;
    return `${seconds}초`;
  }
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

const FRUIT_ACCENTS: Record<FruitId, string> = {
  apple: "#f26b6b",
  banana: "#f5cf47",
  peach: "#ff9d86",
  grape: "#9b7cf2",
  pineapple: "#f3b84b",
};

interface FruitCopy {
  name: string;
  headline: string;
  hint: string;
}

interface PermissionCopy {
  label: string;
  description: string;
  shortLabel: string;
}

interface Copy {
  docTitle: string;
  skipToContent: string;
  brandSuffix: string;
  backToSupport: string;
  footerSupport: string;
  languageLabel: string;
  themeLabel: string;
  themeNames: Record<Theme, string>;
  title: string;
  webChip: string;
  statusLabel: string;
  statusDetail: string;
  topicsTitle: string;
  topicsDesc: string;
  topicsBadge: string;
  fruitAria: (name: string, headline: string) => string;
  fruits: Record<FruitId, FruitCopy>;
  requestTitle: string;
  requestUnavailable: string;
  requestDesc: string;
  selectedTopicPrefix: string;
  requestButton: (fruitName: string) => string;
  requestNotSent: string;
  requestAttachedPrefix: string;
  requestNoPermissionsAttached: string;
  requestLocalExpiry: string;
  requestCancelLabel: string;
  requestCancelledLocal: string;
  requestExpiredLocal: string;
  requestChangedLocal: string;
  privacyNote: string;
  permissionsTitle: string;
  permissionsBadge: string;
  permissionsDesc: string;
  noPermissionsGranted: string;
  willRequestPrefix: string;
  noneSelected: string;
  resetPermissions: string;
  permissionsNote: string;
  permissions: Record<PermissionKey, PermissionCopy>;
  footerProduct: string;
  footerState: string;
  footerStateConnected: string;
  statusConnected: string;
  statusReadyDetail: string;
  topicsBadgeConnected: string;
  topicsDescConnected: string;
  ticketStateLabels: Record<SupportTicketState, string>;
  ticketStateDetails: Record<SupportTicketState, string>;
  hostLabel: string;
  consentLabel: string;
  hostStateLabels: Record<HostState, string>;
  consentStateLabels: Record<ConsentState, string>;
  ticketTitle: string;
  ticketIdle: string;
  ticketRemaining: (remaining: string) => string;
  ticketExpiredNow: string;
  ticketTerminalHint: string;
  ticketHostPendingCancel: string;
  ticketStopPending: string;
  ticketHandoffNotice: string;
  ticketConsentRequired: string;
  ticketRecoveryHint: string;
  grantConsent: string;
  updateConsent: string;
  confirmConsent: string;
  revokeConsent: string;
  grantingConsent: string;
  revokingConsent: string;
  refreshStatus: string;
  refreshingStatus: string;
  requestButtonHostPending: string;
  requestReadyBadge: string;
  requestReadyDesc: string;
  requestButtonReady: (fruitName: string) => string;
  requestButtonNew: (fruitName: string) => string;
  requestButtonPending: string;
  requestSending: string;
  cancelTicket: string;
  cancellingTicket: string;
  permissionsBadgeGranted: string;
  permissionsConnectedDesc: string;
  permissionsConnectedNote: string;
  grantedForTicketPrefix: string;
  willIssuePrefix: string;
  supportErrInvalid: string;
  supportErrMissing: string;
  supportErrConflict: string;
  supportErrLimited: string;
  supportErrGeneric: string;
}

const COPY: Record<Lang, Copy> = {
  ko: {
    docTitle: `${BRAND_NAME} Customer`,
    skipToContent: "본문으로 건너뛰기",
    brandSuffix: "Customer",
    backToSupport: "지원 포털",
    footerSupport: "지원 포털",
    languageLabel: "표시 언어",
    themeLabel: "화면 테마",
    themeNames: { dark: "다크", light: "라이트" },
    title: "원격지원 요청",
    webChip: "고객용 클라이언트",
    statusLabel: "지원 접수 꺼짐",
    statusDetail: "지원 접수 서비스를 사용할 수 없습니다.",
    topicsTitle: "도움 유형",
    topicsDesc: "상황과 가장 가까운 항목을 선택하세요. 선택은 이 화면에만 유지됩니다.",
    topicsBadge: "1단계",
    fruitAria: (name, headline) => `${name} — ${headline}`,
    fruits: {
      apple: {
        name: "사과",
        headline: "화면이 멈추거나 PC가 느려요",
        hint: "화면·성능",
      },
      banana: {
        name: "바나나",
        headline: "네트워크·프린터 연결이 끊겨요",
        hint: "네트워크·장치",
      },
      peach: {
        name: "복숭아",
        headline: "프로그램 설치·설정이 어려워요",
        hint: "설치·설정",
      },
      grape: {
        name: "포도",
        headline: "로그인·보안 인증이 안 돼요",
        hint: "로그인·보안",
      },
      pineapple: {
        name: "파인애플",
        headline: "화면을 바로 보여주고 싶어요",
        hint: "화면 공유",
      },
    },
    requestTitle: "지원 요청",
    requestUnavailable: "요청 불가",
    requestDesc:
      "신뢰할 수 있는 백엔드가 연결되면 요청을 보낼 수 있습니다. 지금은 접수가 비활성화되어 있습니다.",
    selectedTopicPrefix: "선택한 도움 유형",
    requestButton: (fruitName) => `${fruitName} · 사용 가능 여부 확인`,
    requestNotSent: "요청이 전송되지 않았습니다. 신뢰할 수 있는 백엔드가 아직 연결되지 않았습니다.",
    requestAttachedPrefix: "이 요청에 연결된 권한",
    requestNoPermissionsAttached: "이 요청에 연결된 권한 없음",
    requestLocalExpiry: `화면의 선택은 ${CUSTOMER_CONSENT_LIFETIME_MS / 1000}초 후 만료되며, 만료되면 권한이 초기화됩니다.`,
    requestCancelLabel: "선택 취소",
    requestCancelledLocal:
      "선택한 권한과 화면의 요청 초안을 지웠습니다. 요청은 전송되지 않았습니다.",
    requestExpiredLocal:
      "선택한 권한이 만료되어 초기화되었습니다. 요청은 전송되지 않았습니다.",
    requestChangedLocal:
      "권한 선택이 바뀌어 화면의 요청 초안을 초기화했습니다. 요청은 전송되지 않았습니다.",
    privacyNote:
      "선택한 내용은 연결 전까지 이 화면에만 머뭅니다. 비밀번호는 묻지 않습니다.",
    permissionsTitle: "요청할 권한 선택",
    permissionsBadge: "허용 전",
    permissionsDesc:
      "요청 후 직접 동의 버튼을 눌러야 권한이 적용됩니다. 스위치를 바꾸는 것만으로는 허용되지 않습니다.",
    noPermissionsGranted: "현재 허용된 권한 없음",
    willRequestPrefix: "연결 시 요청",
    noneSelected: "선택 없음",
    resetPermissions: "권한 선택 모두 초기화",
    permissionsNote: "원격 제어를 켜면 화면 보기도 함께 선택되며, 화면 보기를 끄면 원격 제어도 해제됩니다.",
    permissions: {
      allowViewScreen: {
        label: "내 화면 보기 허용",
        description: "상담원이 현재 화면을 볼 수 있도록 요청합니다",
        shortLabel: "화면 보기",
      },
      allowMouseKeyboard: {
        label: "마우스·키보드 원격 제어",
        description: "동의한 동안 상담원이 함께 조작하도록 요청합니다",
        shortLabel: "원격 제어",
      },
      allowFileClipboard: {
        label: "클립보드·파일 전송",
        description: "텍스트 복사와 지원 파일 전송을 요청합니다",
        shortLabel: "클립보드·파일",
      },
      enablePrivacyScreen: {
        label: "프라이버시 화면 가림",
        description: "주변에서 보이지 않도록 화면을 어둡게 가리는 옵션입니다",
        shortLabel: "프라이버시 가림",
      },
    },
    footerProduct: `${BRAND_NAME} 고객 클라이언트`,
    footerState: "지원 접수 꺼짐",
    footerStateConnected: "지원 접수 가능",
    statusConnected: "지원 접수 가능",
    statusReadyDetail: "도움 요청을 보내면 상담원이 확인합니다.",
    topicsBadgeConnected: "1단계",
    topicsDescConnected:
      "도움 유형을 선택한 뒤 지원 요청을 보내세요. 요청 상태와 실제 호스트 연결 상태는 별도로 표시됩니다.",
    ticketStateLabels: {
      waiting: "상담원 대기 중",
      assigned: "상담원 배정됨",
      active: "지원 진행 중",
      cancelled: "취소됨",
      closed: "종료됨",
      expired: "만료됨",
    },
    ticketStateDetails: {
      waiting: "지원 요청이 접수되어 상담원을 기다리고 있습니다.",
      assigned:
        "상담원이 배정되었습니다. 권한은 자동으로 허용되지 않으며 직접 동의해야 합니다.",
      active:
        "지원 진행 상태입니다. 실제 호스트 연결은 별도로 표시되며 호스트가 확인한 경우에만 연결됨으로 표시됩니다.",
      cancelled: "지원 요청을 취소했습니다.",
      closed: "지원 요청이 종료되었습니다.",
      expired: "지원 요청이 만료되었습니다.",
    },
    hostLabel: "호스트 연결",
    consentLabel: "권한 동의",
    hostStateLabels: {
      none: "호스트 연결 없음",
      starting: "시작 요청 확인됨 · 호스트 응답 대기",
      connected: "호스트 연결됨",
      stopping: "중지 요청됨 · 호스트 확인 대기",
      stopped: "호스트 중지 확인됨",
      failed: "호스트 연결 실패",
    },
    consentStateLabels: {
      none: "동의 없음",
      granted: "동의됨",
      expired: "동의 만료",
      revoked: "동의 철회됨",
    },
    ticketTitle: "지원 요청 상태",
    ticketIdle: "아직 진행 중인 지원 요청이 없습니다.",
    ticketRemaining: (remaining) => `요청 만료까지 ${remaining}`,
    ticketExpiredNow: "지원 요청이 만료되었습니다.",
    ticketTerminalHint: "새 도움 요청을 보내면 새 티켓이 만들어집니다.",
    ticketHostPendingCancel:
      "요청이 취소되었습니다. 호스트가 중지를 확인할 때까지 이 상태가 유지됩니다.",
    ticketStopPending:
      "중지 요청을 보냈습니다. 호스트가 중지를 확인할 때까지 이 상태가 유지됩니다.",
    ticketHandoffNotice:
      "상담원이 변경되어 동의가 초기화되었습니다. 권한을 확인한 뒤 새 상담원에게 다시 동의해 주세요.",
    ticketConsentRequired:
      "현재 상담원에게 적용할 권한을 확인한 뒤 동의 버튼을 눌러 주세요. 자동으로 허용되지 않습니다.",
    ticketRecoveryHint:
      "현재 상태를 확인하지 못했습니다. 계속하기 전에 상태를 확인해 주세요.",
    grantConsent: "권한 동의하기",
    updateConsent: "동의 변경",
    confirmConsent: "새 상담원에게 동의",
    revokeConsent: "동의 철회",
    grantingConsent: "동의 전송 중…",
    revokingConsent: "동의 철회 중…",
    refreshStatus: "상태 확인",
    refreshingStatus: "상태 확인 중…",
    requestButtonHostPending: "호스트 중지 확인 대기",
    requestReadyBadge: "요청 가능",
    requestReadyDesc:
      "도움 요청을 보내면 상담원이 요청을 확인합니다. 권한은 자동으로 허용되지 않으며 요청을 만든 뒤 직접 동의해야 합니다.",
    requestButtonReady: (fruitName) => `${fruitName} · 도움 요청 보내기`,
    requestButtonNew: (fruitName) => `${fruitName} · 새 도움 요청 보내기`,
    requestButtonPending: "지원 요청 진행 중",
    requestSending: "요청 보내는 중…",
    cancelTicket: "요청 취소",
    cancellingTicket: "취소 중…",
    permissionsBadgeGranted: "동의됨",
    permissionsConnectedDesc:
      "권한을 고른 뒤 동의하기 또는 동의 변경 버튼을 눌러야 현재 티켓에 적용됩니다. 동의 없이 자동으로 허용되지 않습니다.",
    permissionsConnectedNote:
      "상담원이 다른 상담원에게 넘기면 동의가 초기화되며 새 상담원에게 다시 동의해야 합니다.",
    grantedForTicketPrefix: "이 티켓에 동의된 권한",
    willIssuePrefix: "요청 시 동의",
    supportErrInvalid: "입력한 요청 내용을 확인해 주세요.",
    supportErrMissing: "지원 요청을 찾을 수 없습니다.",
    supportErrConflict: "요청 상태가 바뀌었습니다. 잠시 후 다시 시도해 주세요.",
    supportErrLimited: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
    supportErrGeneric: "지원 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  },
  en: {
    docTitle: `${BRAND_NAME} Customer`,
    skipToContent: "Skip to main content",
    brandSuffix: "Customer",
    backToSupport: "Support portal",
    footerSupport: "Support portal",
    languageLabel: "Display language",
    themeLabel: "Color theme",
    themeNames: { dark: "Dark", light: "Light" },
    title: "Remote support request",
    webChip: "Customer client",
    statusLabel: "Support intake off",
    statusDetail: "Support intake is unavailable right now.",
    topicsTitle: "Help topic",
    topicsDesc: "Choose the closest match. Your choice stays on this screen only.",
    topicsBadge: "Step 1",
    fruitAria: (name, headline) => `${name} — ${headline}`,
    fruits: {
      apple: {
        name: "Apple",
        headline: "My screen freezes or feels slow",
        hint: "Display & speed",
      },
      banana: {
        name: "Banana",
        headline: "Network or printer keeps dropping",
        hint: "Network & devices",
      },
      peach: {
        name: "Peach",
        headline: "Installing or setting up an app is hard",
        hint: "Install & setup",
      },
      grape: {
        name: "Grape",
        headline: "Sign-in or security checks fail",
        hint: "Sign-in & security",
      },
      pineapple: {
        name: "Pineapple",
        headline: "I want to show my screen right away",
        hint: "Screen sharing",
      },
    },
    requestTitle: "Support request",
    requestUnavailable: "Requests unavailable",
    requestDesc:
      "Requests can be sent once a trusted backend is connected. Intake is inactive for now.",
    selectedTopicPrefix: "Selected topic",
    requestButton: (fruitName) => `${fruitName} · Check availability`,
    requestNotSent: "Request not sent. No trusted backend is connected yet.",
    requestAttachedPrefix: "Permissions attached to this request",
    requestNoPermissionsAttached: "No permissions attached to this request",
    requestLocalExpiry: `Local selections expire after ${CUSTOMER_CONSENT_LIFETIME_MS / 1000} seconds and reset your permissions.`,
    requestCancelLabel: "Cancel selection",
    requestCancelledLocal:
      "Cleared your selected permissions and local request draft. No request was sent.",
    requestExpiredLocal:
      "Your selected permissions expired and were cleared. No request was sent.",
    requestChangedLocal:
      "Your permission selection changed, so the local request draft was reset. No request was sent.",
    privacyNote:
      "Choices stay on this screen until you connect. We never ask for passwords.",
    permissionsTitle: "Permissions to request",
    permissionsBadge: "Not granted",
    permissionsDesc:
      "Permissions apply only after you press the consent button. Changing switches alone does not grant access.",
    noPermissionsGranted: "No permissions granted yet",
    willRequestPrefix: "Request on connect",
    noneSelected: "None selected",
    resetPermissions: "Reset all permission selections",
    permissionsNote:
      "Enabling remote control also selects screen viewing. Turning off screen viewing clears remote control.",
    permissions: {
      allowViewScreen: {
        label: "Allow screen viewing",
        description: "Ask to let the agent view your current screen",
        shortLabel: "Screen view",
      },
      allowMouseKeyboard: {
        label: "Remote mouse & keyboard",
        description: "Ask to let the agent control input while you consent",
        shortLabel: "Remote control",
      },
      allowFileClipboard: {
        label: "Clipboard & file transfer",
        description: "Request text copy and support file transfer",
        shortLabel: "Clipboard & files",
      },
      enablePrivacyScreen: {
        label: "Privacy screen",
        description: "Option to dim the screen so people nearby cannot see it",
        shortLabel: "Privacy screen",
      },
    },
    footerProduct: `${BRAND_NAME} Customer Client`,
    footerState: "Support intake off",
    footerStateConnected: "Support intake available",
    statusConnected: "Support intake ready",
    statusReadyDetail: "Send a help request and an agent can review it.",
    topicsBadgeConnected: "Step 1",
    topicsDescConnected:
      "Choose a help topic, then send a support request. Request status and real host connection are shown separately.",
    ticketStateLabels: {
      waiting: "Waiting for an agent",
      assigned: "Agent assigned",
      active: "Support in progress",
      cancelled: "Cancelled",
      closed: "Closed",
      expired: "Expired",
    },
    ticketStateDetails: {
      waiting: "Your request was sent and is waiting for an agent.",
      assigned:
        "An agent has been assigned. Nothing is granted automatically; grant consent explicitly.",
      active:
        "The support workflow is in progress. Host connection is shown separately and only after the host confirms it.",
      cancelled: "Your support request was cancelled.",
      closed: "Your support request has ended.",
      expired: "Your support request has expired.",
    },
    hostLabel: "Host connection",
    consentLabel: "Consent",
    hostStateLabels: {
      none: "No host connection yet",
      starting: "Start acknowledged · waiting for host",
      connected: "Host connected",
      stopping: "Stop requested · waiting for host",
      stopped: "Host stop confirmed",
      failed: "Host connection failed",
    },
    consentStateLabels: {
      none: "No consent",
      granted: "Consented",
      expired: "Consent expired",
      revoked: "Consent revoked",
    },
    ticketTitle: "Support request status",
    ticketIdle: "No support request in progress yet.",
    ticketRemaining: (remaining) => `Request expires in ${remaining}`,
    ticketExpiredNow: "This support request has expired.",
    ticketTerminalHint: "Send a new help request to create a new ticket.",
    ticketHostPendingCancel:
      "Request cancelled. This stays visible until the host confirms it stopped.",
    ticketStopPending:
      "Stop requested. This stays visible until the host confirms it stopped.",
    ticketHandoffNotice:
      "The agent changed, so consent was cleared. Review permissions and grant consent again for the new agent.",
    ticketConsentRequired:
      "Review the permissions for the current agent, then press the consent button. Nothing is granted automatically.",
    ticketRecoveryHint:
      "The current status could not be verified. Check status before continuing.",
    grantConsent: "Grant consent",
    updateConsent: "Update consent",
    confirmConsent: "Confirm consent for new agent",
    revokeConsent: "Revoke consent",
    grantingConsent: "Sending consent…",
    revokingConsent: "Revoking…",
    refreshStatus: "Check status",
    refreshingStatus: "Checking status…",
    requestButtonHostPending: "Waiting for host stop",
    requestReadyBadge: "Available",
    requestReadyDesc:
      "Sending a help request lets an agent review it. Nothing is granted automatically; confirm consent explicitly after the request is created.",
    requestButtonReady: (fruitName) => `${fruitName} · Send help request`,
    requestButtonNew: (fruitName) => `${fruitName} · Send new help request`,
    requestButtonPending: "Support request in progress",
    requestSending: "Sending request…",
    cancelTicket: "Cancel request",
    cancellingTicket: "Cancelling…",
    permissionsBadgeGranted: "Consented",
    permissionsConnectedDesc:
      "Select permissions, then press Grant consent or Update consent to apply them to this ticket. Nothing is granted automatically.",
    permissionsConnectedNote:
      "A handoff to another agent clears consent and requires explicit confirmation for the new agent.",
    grantedForTicketPrefix: "Permissions consented for this ticket",
    willIssuePrefix: "Consent on request",
    supportErrInvalid: "Please check your request details.",
    supportErrMissing: "This support request could not be found.",
    supportErrConflict: "The request state changed. Please try again shortly.",
    supportErrLimited: "Too many requests. Please try again shortly.",
    supportErrGeneric: "Could not complete the support request. Please try again.",
  },
};

function detectLanguage(): Lang {
  if (typeof navigator === "undefined") return "en";
  return navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
}

function BrandMarkIcon() {
  return (
    <img
      className="cc-brand-svg"
      src={brandIconSrc(
        typeof document !== "undefined" &&
          document.querySelector('link[rel="icon"]')?.getAttribute("href") === "/support-icon.svg"
          ? "/support-icon.svg"
          : "../icon.svg",
      )}
      alt=""
      width={24}
      height={24}
    />
  );
}

function LanguageIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.8" stroke="currentColor" strokeWidth="1.8" />
      <path d="M3.4 12h17.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path
        d="M12 3.2c2.6 2.5 4 5.5 4 8.8s-1.4 6.3-4 8.8c-2.6-2.5-4-5.5-4-8.8s1.4-6.3 4-8.8Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="4.2" stroke="currentColor" strokeWidth="1.9" />
      <path
        d="M12 2.8v2.2M12 19v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.8 12H5M19 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M20.2 14.8A8.4 8.4 0 0 1 9.2 3.8a8.4 8.4 0 1 0 11 11Z"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M14.5 6 8.5 12l6 6M8.8 12h9.7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ArrowRightIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="m9.5 6 6 6-6 6M14.2 12H4.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="m5.5 12.5 4.2 4.2 8.8-9.4"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M19.2 8.4V4.8l-3.1 2.4A7.6 7.6 0 1 0 19.4 14"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M19.2 4.8h-3.6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function UnplugIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M9 3.8v3.4M15 3.8v3.4M6.5 7.2h11v2.4a5.5 5.5 0 0 1-11 0V7.2ZM12 15.1v2.2M8.8 19.5h6.4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m4.4 4.4 15.2 15.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M12 3.2 19 6v5.1c0 4.5-2.9 7.6-7 9.7-4.1-2.1-7-5.2-7-9.7V6l7-2.8Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="m8.8 11.8 2.2 2.2 4.3-4.4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function MonitorIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M8.5 19.5h7M12 16v3.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PointerIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M6.2 4.2 17.8 11l-4.9 1.5-2.1 4.9L6.2 4.2Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="m13.1 12.6 4 4.1M4.4 9.4l-1.9-.5M7.7 5.1 7.2 3.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ClipboardIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="4.5" y="5" width="11.5" height="14.5" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M8.5 5V4.2c0-.8.6-1.4 1.4-1.4h2.2c.8 0 1.4.6 1.4 1.4V5M8 10h4.5M8 13.2h3"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M15.5 16.2 19 12.7m0 0h-3m3 0v3"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PrivacyIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M3.5 12s3.1-5.2 8.5-5.2c1.2 0 2.3.2 3.3.6M20.5 12s-3.1 5.2-8.5 5.2c-1.2 0-2.3-.2-3.3-.6"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M9.9 9.9a3 3 0 0 0 4.2 4.2M4.5 4.5l15 15"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PermissionIcon({ id }: { id: PermissionKey }) {
  switch (id) {
    case "allowViewScreen":
      return <MonitorIcon />;
    case "allowMouseKeyboard":
      return <PointerIcon />;
    case "allowFileClipboard":
      return <ClipboardIcon />;
    case "enablePrivacyScreen":
      return <PrivacyIcon />;
  }
}

export function CustomerClient({
  handoff: portalHandoff,
  onSupport,
}: {
  handoff?: { topic: FruitId; lang: Lang } | null;
  onSupport?: (topic: FruitId, lang: Lang) => void;
}) {
  const [lang, setLang] = useState<Lang>(() => portalHandoff?.lang ?? detectLanguage());
  const [theme, setTheme] = useState<Theme>("dark");
  const [selectedFruit, setSelectedFruit] = useState<FruitId>(
    () => portalHandoff?.topic ?? "apple",
  );
  const [consent, setConsent] = useState<CustomerConsentState>(createCustomerConsentState);
  const [requestDetailsOpen, setRequestDetailsOpen] = useState(false);
  const [requestNotice, setRequestNotice] = useState<RequestNotice>(null);
  const [supportEnabled, setSupportEnabled] = useState(false);
  const [supportTicket, setSupportTicket] = useState<SupportTicket | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [issueBusy, setIssueBusy] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [pendingCreateRetry, setPendingCreateRetry] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [hostStopPending, setHostStopPending] = useState(false);
  const [stopEvidencePending, setStopEvidencePending] = useState(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketRecoveryRequired, setTicketRecoveryRequired] = useState(false);
  const [handoffNotice, setHandoffNotice] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [scopeSyncPending, setScopeSyncPending] = useState(false);
  const [restoreEpoch, setRestoreEpoch] = useState(0);
  const latestTicketRef = useRef<SupportTicket | null>(null);
  const pinnedTicketRef = useRef<{ id: string; key: string } | null>(null);
  const scopeSyncPendingRef = useRef(false);
  const recheckCapabilitiesRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const mutationControllersRef = useRef<Set<AbortController>>(new Set());
  const consentControllersRef = useRef<Set<AbortController>>(new Set());
  const cancelIntentRef = useRef(0);
  const pendingCreateRef = useRef<PendingCreate | null>(null);
  const hostStopPendingRef = useRef(false);
  const stopEvidenceRef = useRef<HostStopEvidence | null>(null);
  const ticketGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const previousTicketIdRef = useRef<string | null>(null);
  const previousOwnerRef = useRef<string | null | undefined>(undefined);
  const lastKnownOwnerRef = useRef<string | null | undefined>(undefined);
  const clearedTerminalTicketRef = useRef<string | null>(null);
  const expiredTicketRef = useRef<string | null>(null);
  const consentQueueRef = useRef<Promise<void>>(Promise.resolve());
  const cancelInFlightRef = useRef(false);
  const stopFailureRecoveryRef = useRef(false);
  const revokeQueuedRef = useRef(false);
  const embedded = onSupport != null;

  const copy = COPY[lang];
  const permissions = consent.permissions;
  const activeRequest: CustomerConsentRequest | null = consent.request;
  const selectedPermissionLabels = PERMISSION_KEYS.filter((key) => permissions[key]).map(
    (key) => copy.permissions[key].shortLabel,
  );
  const attachedPermissionLabels =
    activeRequest?.permissions.map((key) => copy.permissions[key].shortLabel) ?? [];

  // ── Support ticket service (enabled only when /api/support/capabilities says so) ──
  const ticketTerminal =
    supportTicket != null && isTerminalTicketState(supportTicket.state);
  const ticketLive = supportTicket != null && !ticketTerminal;
  const ticketExpired = supportTicket != null && nowMs >= supportTicket.expiresAt;
  const baseHostState: HostState = supportTicket?.hostState ?? "none";
  const hostPending =
    supportTicket != null && (hostStopPending || isHostPendingState(supportTicket.hostState));
  const hostState: HostState =
    supportTicket == null
      ? "none"
      : hostStopPending && baseHostState !== "stopped"
        ? "stopping"
        : baseHostState;
  const ticketBlocksNew = supportTicket != null && (!ticketTerminal || hostPending);
  const effectiveConsentState: ConsentState = displayedConsentState(supportTicket, nowMs);
  const consentActive = isConsentActive(supportTicket, nowMs);
  const serverTopicFruit =
    supportTicket != null && isCustomerTopic(supportTicket.topic) ? supportTicket.topic : null;
  const topicLocked =
    supportTicket != null
      ? !ticketTerminal || hostPending || ticketRecoveryRequired
      : createBusy || pendingCreateRetry || ticketRecoveryRequired;
  const displayedFruit: FruitId =
    topicLocked && serverTopicFruit != null ? serverTopicFruit : selectedFruit;
  const topic = copy.fruits[displayedFruit];
  const stopRequested =
    hostStopPending || (supportTicket != null && supportTicket.hostState === "stopping");
  const issueAllowed =
    supportEnabled &&
    !ticketRecoveryRequired &&
    canIssueConsent(supportTicket, nowMs, stopRequested);
  const grantedTicketLabels =
    supportTicket && consentActive
      ? PERMISSION_KEYS.filter((key) => supportTicket.permissions[key]).map(
          (key) => copy.permissions[key].shortLabel,
        )
      : [];
  const mutationBusy = createBusy || issueBusy || revokeBusy || cancelBusy || refreshBusy;
  const scopeGate = supportEnabled && scopeSyncPending;
  const formLocked = mutationBusy || ticketRecoveryRequired || scopeGate;
  const canCreateTicket =
    supportEnabled &&
    !ticketBlocksNew &&
    !restoreBusy &&
    !scopeGate &&
    !stopEvidencePending &&
    !createBusy &&
    !issueBusy &&
    !revokeBusy &&
    !cancelBusy &&
    !refreshBusy &&
    (!ticketRecoveryRequired || pendingCreateRetry);
  const statusView = supportEnabled
    ? stopEvidencePending
      ? {
          label: copy.requestButtonHostPending,
          detail: copy.ticketStopPending,
          state: "stopping",
        }
      : supportTicket
        ? {
            label: copy.ticketStateLabels[supportTicket.state],
            detail: copy.ticketStateDetails[supportTicket.state],
            state: supportTicket.state as string,
          }
        : { label: copy.statusConnected, detail: copy.statusReadyDetail, state: "ready" }
    : { label: copy.statusLabel, detail: copy.statusDetail, state: "disconnected" };
  const permissionBadgeLabel = supportEnabled
    ? consentActive
      ? copy.permissionsBadgeGranted
      : supportTicket &&
          (effectiveConsentState === "expired" || effectiveConsentState === "revoked")
        ? copy.consentStateLabels[effectiveConsentState]
        : copy.permissionsBadge
    : copy.permissionsBadge;

  const syncStopEvidence = useCallback((next: HostStopEvidence | null) => {
    const previous = stopEvidenceRef.current;
    if (
      previous === next ||
      (previous != null &&
        next != null &&
        previous.key === next.key &&
        previous.ticketId === next.ticketId)
    ) {
      return;
    }
    const change = hostStopStorageChange(
      previous,
      next,
      readSupportKey(),
      latestTicketRef.current,
    );
    stopEvidenceRef.current = next;
    if (change.forget != null) {
      forgetHostStop(change.forget.key, change.forget.ticketId);
    }
    if (change.remember != null) {
      rememberHostStop(change.remember.key, change.remember.ticketId);
    }
    setStopEvidencePending(next != null);
  }, []);

  const hydrateStopEvidence = useCallback(
    (key: string | null) => {
      const storedTicketId = readHostStopId(key);
      const hydrated = hydrateHostStopEvidence(
        stopEvidenceRef.current,
        key,
        storedTicketId,
      );
      syncStopEvidence(hydrated);
    },
    [syncStopEvidence],
  );

  const applyTicket = useCallback(
    (next: SupportTicket, options?: TicketApplyOptions): boolean => {
      if (!acceptTicketTransition(latestTicketRef.current, next, options)) return false;
      latestTicketRef.current = next;
      syncStopEvidence(
        nextHostStopEvidence(stopEvidenceRef.current, readSupportKey(), next),
      );
      if (isCustomerTopic(next.topic)) setSelectedFruit(next.topic);
      setSupportTicket(next);
      return true;
    },
    [syncStopEvidence],
  );

  const pinAcceptedTicket = useCallback((ticket: SupportTicket, key: string) => {
    pinnedTicketRef.current = { id: ticket.id, key };
  }, []);

  const clearTicket = useCallback(() => {
    latestTicketRef.current = null;
    pinnedTicketRef.current = null;
    setSupportTicket(null);
  }, []);

  const isCurrentScope = useCallback(
    (key: string, generation: number, signal?: AbortSignal): boolean =>
      mountedRef.current &&
      !signal?.aborted &&
      ticketGenerationRef.current === generation &&
      readSupportKey() === key,
    [],
  );

  const pinnedKeyFor = useCallback((ticketId: string): string | null => {
    const pinned = pinnedTicketRef.current;
    const latest = latestTicketRef.current;
    const key = readSupportKey();
    if (!key || !pinned || !latest) return null;
    if (pinned.id !== latest.id || pinned.id !== ticketId || pinned.key !== key) return null;
    return key;
  }, []);

  const setStopPending = useCallback((value: boolean) => {
    if (hostStopPendingRef.current === value) return;
    hostStopPendingRef.current = value;
    setHostStopPending(value);
  }, []);

  const settleStopPending = useCallback(
    (ticket: SupportTicket) => {
      if (!hostStopPendingRef.current) return;
      const host = ticket.hostState;
      if (host === "stopped") {
        setStopPending(false);
        return;
      }
      if (isTerminalTicketState(ticket.state)) {
        // A terminal ticket with a host still active keeps waiting for the stop receipt.
        // "failed" is pending until the host confirms "stopped"; legacy servers
        // without host fields settle as before.
        if (host === undefined || host === "none") {
          setStopPending(false);
        }
        return;
      }
      // A live ticket is authoritative server state: after a failed stop request the
      // real connected state is shown instead of a local "stopping" intent.
      if (host === "stopping") {
        setStopPending(false);
        return;
      }
      if (host === "failed") return;
      if (stopFailureRecoveryRef.current || !cancelInFlightRef.current) {
        setStopPending(false);
      }
    },
    [setStopPending],
  );

  const canClearKeyForTicket = useCallback((ticket: SupportTicket): boolean => {
    if (!isTerminalTicketState(ticket.state)) return false;
    if (isHostPendingState(ticket.hostState)) return false;
    if (hostStopPendingRef.current && ticket.hostState !== "stopped") return false;
    return true;
  }, []);

  const clearKeyIfCurrent = useCallback(
    (key: string, generation: number): boolean => {
      if (!isCurrentScope(key, generation)) return false;
      if (hasUnconfirmedHostStop(stopEvidenceRef.current, key)) return false;
      const pinned = pinnedTicketRef.current;
      const latest = latestTicketRef.current;
      if (latest != null) {
        if (!pinned || pinned.id !== latest.id || pinned.key !== key) return false;
      } else if (pinned != null && pinned.key !== key) {
        return false;
      }
      clearSupportKey();
      ticketGenerationRef.current += 1;
      syncStopEvidence(null);
      setTicketRecoveryRequired(false);
      return true;
    },
    [isCurrentScope, syncStopEvidence],
  );

  const completePendingCreate = useCallback((key?: string) => {
    const pending = pendingCreateRef.current;
    if (!pending) return;
    if (key !== undefined && pending.key !== key) return;
    pendingCreateRef.current = null;
    setPendingCreateRetry(false);
  }, []);

  const abortInFlightStatus = useCallback(() => {
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
  }, []);

  const releaseScopeSync = useCallback(() => {
    if (!scopeSyncPendingRef.current) return;
    scopeSyncPendingRef.current = false;
    setScopeSyncPending(false);
  }, []);

  // A restored (BFCache) page or a replaced tab key must not keep displaying
  // the old ticket or write its actions to a different ticket. Drop all
  // sensitive local state and gate mutations until a fresh status matches the
  // current authoritative tab key.
  const beginScopeResync = useCallback(() => {
    ticketGenerationRef.current += 1;
    syncStopEvidence(
      hostStopEvidenceOnReset(
        stopEvidenceRef.current,
        readSupportKey(),
        pinnedTicketRef.current,
        latestTicketRef.current,
      ),
    );
    cancelIntentRef.current += 1;
    stopFailureRecoveryRef.current = false;
    abortInFlightStatus();
    for (const controller of mutationControllersRef.current) controller.abort();
    for (const controller of consentControllersRef.current) controller.abort();
    pendingCreateRef.current = null;
    setPendingCreateRetry(false);
    pinnedTicketRef.current = null;
    latestTicketRef.current = null;
    setSupportTicket(null);
    setStopPending(false);
    previousTicketIdRef.current = null;
    previousOwnerRef.current = undefined;
    lastKnownOwnerRef.current = undefined;
    clearedTerminalTicketRef.current = null;
    expiredTicketRef.current = null;
    setHandoffNotice(false);
    setTicketError(null);
    setTicketRecoveryRequired(false);
    setConsent((current) => invalidateCustomerConsent(current));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
    scopeSyncPendingRef.current = true;
    setScopeSyncPending(true);
    setRestoreEpoch((epoch) => epoch + 1);
  }, [abortInFlightStatus, setStopPending, syncStopEvidence]);

  const handleScopeDrift = useCallback(
    (key: string, generation: number, signal?: AbortSignal) => {
      if (!mountedRef.current || signal?.aborted) return;
      if (ticketGenerationRef.current !== generation) return;
      if (readSupportKey() === key) return;
      beginScopeResync();
    },
    [beginScopeResync],
  );

  const enqueueConsentTask = useCallback((task: () => Promise<void>): Promise<void> => {
    const next = consentQueueRef.current.then(task, task);
    consentQueueRef.current = next.catch(() => {});
    return next;
  }, []);

  const supportErrorMessage = (error: unknown): string => {
    const status = errorStatus(error);
    if (status === 400) return copy.supportErrInvalid;
    if (status === 404) return copy.supportErrMissing;
    if (status === 409) return copy.supportErrConflict;
    if (status === 429) return copy.supportErrLimited;
    return copy.supportErrGeneric;
  };
  const requestAlertMessage =
    requestNotice === "expired"
      ? copy.requestExpiredLocal
      : requestNotice === "cancelled"
        ? copy.requestCancelledLocal
        : requestNotice === "changed"
          ? copy.requestChangedLocal
          : copy.requestNotSent;
  const requestAlertVisible = requestDetailsOpen || requestNotice !== null;

  useEffect(() => {
    if (embedded) return;
    document.documentElement.lang = lang;
    document.title = COPY[lang].docTitle;
  }, [embedded, lang]);

  // Leaving the client (page hide, restore, history navigation, background
  // tab or unmount) ends the request scope and clears every selected permission.
  useEffect(() => {
    const clearOnLeave = (event?: Event) => {
      setConsent((current) => invalidateCustomerConsent(current));
      setRequestDetailsOpen(false);
      setRequestNotice(null);
      if (event?.type === "pageshow" && (event as PageTransitionEvent).persisted) {
        recheckCapabilitiesRef.current = true;
        beginScopeResync();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") clearOnLeave();
    };
    window.addEventListener("pagehide", clearOnLeave);
    window.addEventListener("pageshow", clearOnLeave);
    window.addEventListener("popstate", clearOnLeave);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("pagehide", clearOnLeave);
      window.removeEventListener("pageshow", clearOnLeave);
      window.removeEventListener("popstate", clearOnLeave);
      document.removeEventListener("visibilitychange", handleVisibility);
      setConsent((current) => invalidateCustomerConsent(current));
      setRequestDetailsOpen(false);
      setRequestNotice(null);
    };
  }, [beginScopeResync]);

  // A local request draft only lives for CUSTOMER_CONSENT_LIFETIME_MS.
  useEffect(() => {
    if (!activeRequest) return;
    let timer: number | undefined;
    const checkExpiry = () => {
      const now = Date.now();
      if (!isCustomerRequestExpired(activeRequest, now)) {
        timer = window.setTimeout(checkExpiry, Math.max(1, activeRequest.expiresAt - now));
        return;
      }
      setConsent((current) =>
        current.request?.id === activeRequest.id
          ? expireCustomerConsent(current, now)
          : current,
      );
      setRequestDetailsOpen(false);
      setRequestNotice("expired");
    };
    const remaining = activeRequest.expiresAt - Date.now();
    if (remaining <= 0) checkExpiry();
    else timer = window.setTimeout(checkExpiry, remaining);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRequest]);

  // Capabilities probe: fail closed to the offline client when absent/disabled.
  useEffect(() => {
    let alive = true;
    supportAvailable()
      .then((enabled) => {
        if (alive) setSupportEnabled(Boolean(enabled));
      })
      .catch(() => {
        if (alive) setSupportEnabled(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const refreshExistingStatus = useCallback(async (): Promise<
    "resolved" | "pending" | "missing" | "failed" | "aborted"
  > => {
    const key = readSupportKey();
    if (!key) {
      syncStopEvidence(null);
      return "missing";
    }
    const generation = ticketGenerationRef.current;
    const pinned = pinnedTicketRef.current;
    const latest = latestTicketRef.current;
    if (latest != null && (!pinned || pinned.id !== latest.id || pinned.key !== key)) {
      beginScopeResync();
      return "aborted";
    }
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const current = await sendSupportTicket(
        { action: "status", key },
        { signal: controller.signal, timeoutMs: LOOKUP_TIMEOUT_MS },
      );
      if (!isCurrentScope(key, generation, controller.signal)) {
        handleScopeDrift(key, generation, controller.signal);
        return controller.signal.aborted ? "aborted" : "failed";
      }
      const expected = latestTicketRef.current?.id;
      const accepted = applyTicket(current, expected ? { expectedId: expected } : undefined);
      if (!accepted) return "failed";
      pinAcceptedTicket(current, key);
      completePendingCreate(key);
      settleStopPending(current);
      if (canClearKeyForTicket(current)) clearKeyIfCurrent(key, generation);
      if (
        !isHostPendingState(current.hostState) &&
        hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
        readSupportKey() === key
      ) {
        return "pending";
      }
      return "resolved";
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortedError(error)) return "aborted";
      if (!isCurrentScope(key, generation, controller.signal)) {
        handleScopeDrift(key, generation, controller.signal);
        return controller.signal.aborted ? "aborted" : "failed";
      }
      const status = errorStatus(error);
      if (status === 404 || status === 400) {
        // A premature/late 404 must not clear the retained key or a newer ticket.
        return "missing";
      }
      return "failed";
    } finally {
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
    }
  }, [
    applyTicket,
    beginScopeResync,
    canClearKeyForTicket,
    clearKeyIfCurrent,
    completePendingCreate,
    handleScopeDrift,
    isCurrentScope,
    pinAcceptedTicket,
    settleStopPending,
    syncStopEvidence,
  ]);

  // Track agent handoffs: lost or replaced owners (including A -> null -> B)
  // clear local permission selections and require an explicit recheck.
  useEffect(() => {
    if (!supportTicket) {
      previousTicketIdRef.current = null;
      previousOwnerRef.current = undefined;
      lastKnownOwnerRef.current = undefined;
      return;
    }
    if (previousTicketIdRef.current !== supportTicket.id) {
      previousTicketIdRef.current = supportTicket.id;
      previousOwnerRef.current = supportTicket.ownerId;
      lastKnownOwnerRef.current = supportTicket.ownerId;
      setHandoffNotice(false);
      return;
    }
    const previousOwner = previousOwnerRef.current;
    previousOwnerRef.current = supportTicket.ownerId;
    const transition = ownerTransition(previousOwner, supportTicket.ownerId);
    if (transition === "none") return;
    if (
      transition === "lost" ||
      transition === "replaced" ||
      (transition === "assigned" && lastKnownOwnerRef.current != null)
    ) {
      setHandoffNotice(true);
      setConsent((current) => invalidateCustomerConsent(current));
      setRequestDetailsOpen(false);
    }
    if (supportTicket.ownerId != null) lastKnownOwnerRef.current = supportTicket.ownerId;
  }, [supportTicket]);

  // End, cancellation, expiry and live ticket expiry clear local selections.
  useEffect(() => {
    if (!supportTicket) {
      clearedTerminalTicketRef.current = null;
      expiredTicketRef.current = null;
      return;
    }
    if (isTerminalTicketState(supportTicket.state)) {
      if (clearedTerminalTicketRef.current !== supportTicket.id) {
        clearedTerminalTicketRef.current = supportTicket.id;
        setConsent((current) => invalidateCustomerConsent(current));
        setRequestDetailsOpen(false);
      }
      return;
    }
    if (
      nowMs >= supportTicket.expiresAt &&
      expiredTicketRef.current !== supportTicket.id
    ) {
      expiredTicketRef.current = supportTicket.id;
      setConsent((current) => invalidateCustomerConsent(current));
      setRequestDetailsOpen(false);
    }
  }, [supportTicket, nowMs]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollAbortRef.current?.abort();
      refreshAbortRef.current?.abort();
      for (const controller of mutationControllersRef.current) controller.abort();
      mutationControllersRef.current.clear();
    };
  }, []);

  // Hydrate a same-key pending host stop after a cold reload or a portal
  // transition. The marker only blocks an unsafe reset; it never grants access.
  useEffect(() => {
    hydrateStopEvidence(readSupportKey());
  }, [hydrateStopEvidence, portalHandoff, supportEnabled, restoreEpoch]);

  // Same-tab handoff / retry: read the current ticket for the retained key.
  // Never creates a ticket here; creation only happens on explicit request.
  useEffect(() => {
    // A persisted BFCache restore re-verifies capabilities before the status
    // phase; unsupported capabilities fail closed without showing stale state.
    if (recheckCapabilitiesRef.current) {
      recheckCapabilitiesRef.current = false;
      let alive = true;
      setRestoreBusy(true);
      supportAvailable()
        .then((enabled) => {
          if (!alive || !mountedRef.current) return;
          if (!enabled) {
            setSupportEnabled(false);
            setRestoreBusy(false);
            setTicketError(null);
            setTicketRecoveryRequired(false);
            releaseScopeSync();
            return;
          }
          setSupportEnabled(true);
          setRestoreEpoch((epoch) => epoch + 1);
        })
        .catch(() => {
          if (!alive || !mountedRef.current) return;
          setSupportEnabled(false);
          setRestoreBusy(false);
          setTicketError(null);
          setTicketRecoveryRequired(false);
          releaseScopeSync();
        });
      return () => {
        alive = false;
      };
    }
    if (!supportEnabled) {
      setRestoreBusy(false);
      setTicketRecoveryRequired(false);
      releaseScopeSync();
      return;
    }
    const key = readSupportKey();
    if (!key) {
      setRestoreBusy(false);
      setTicketError(null);
      setTicketRecoveryRequired(false);
      releaseScopeSync();
      syncStopEvidence(null);
      return;
    }
    hydrateStopEvidence(key);
    const generation = ticketGenerationRef.current;
    let alive = true;
    const controller = new AbortController();
    setRestoreBusy(true);
    sendSupportTicket(
      { action: "status", key },
      { signal: controller.signal, timeoutMs: LOOKUP_TIMEOUT_MS },
    )
      .then((current) => {
        if (!alive || controller.signal.aborted) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const expected = latestTicketRef.current?.id;
        const accepted = applyTicket(current, expected ? { expectedId: expected } : undefined);
        if (!accepted) {
          setTicketError(copy.supportErrConflict);
          setTicketRecoveryRequired(true);
          return;
        }
        pinAcceptedTicket(current, key);
        completePendingCreate(key);
        settleStopPending(current);
        setTicketError(null);
        setTicketRecoveryRequired(false);
        releaseScopeSync();
        if (canClearKeyForTicket(current)) clearKeyIfCurrent(key, generation);
        if (
          !isHostPendingState(current.hostState) &&
          hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
          readSupportKey() === key
        ) {
          setTicketRecoveryRequired(true);
        }
      })
      .catch((error: unknown) => {
        if (!alive || controller.signal.aborted || isAbortedError(error)) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const status = errorStatus(error);
        if (status === 404 || status === 400) {
          // Definitive missing for the current key: discard it only when no
          // newer in-memory ticket or pending create owns the scope and no
          // host stop still awaits a trustworthy final confirmation.
          if (latestTicketRef.current == null && pendingCreateRef.current == null) {
            setTicketError(copy.supportErrMissing);
            const stopUnconfirmed = hasUnconfirmedHostStop(stopEvidenceRef.current, key);
            if (!stopUnconfirmed && clearKeyIfCurrent(key, generation)) {
              setTicketRecoveryRequired(false);
              releaseScopeSync();
            } else {
              setTicketRecoveryRequired(true);
            }
          } else {
            setTicketError(copy.supportErrMissing);
            setTicketRecoveryRequired(true);
          }
          return;
        }
        // A temporary status error keeps the retained key and blocks a duplicate
        // create until the authoritative status can be restored.
        setTicketError(supportErrorMessage(error));
        setTicketRecoveryRequired(true);
      })
      .finally(() => {
        if (alive && mountedRef.current) setRestoreBusy(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [
    supportEnabled,
    restoreEpoch,
    applyTicket,
    canClearKeyForTicket,
    clearKeyIfCurrent,
    completePendingCreate,
    copy,
    handleScopeDrift,
    isCurrentScope,
    pinAcceptedTicket,
    releaseScopeSync,
    settleStopPending,
    syncStopEvidence,
    hydrateStopEvidence,
  ]);

  // Status polling while a ticket is live, or while a cancelled ticket still
  // awaits the trusted host's final stop receipt. The local key is retained
  // until that receipt arrives so the pending host state stays visible.
  const pollTicketId =
    supportEnabled &&
    supportTicket != null &&
    (!ticketTerminal || hostPending || stopEvidencePending)
      ? supportTicket.id
      : null;
  useEffect(() => {
    if (!supportEnabled || !pollTicketId) return;
    let alive = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight || !alive) return;
      const key = readSupportKey();
      if (!key) return;
      const latest = latestTicketRef.current;
      if (latest == null) return;
      const pinned = pinnedTicketRef.current;
      if (!pinned || pinned.id !== latest.id || pinned.key !== key) {
        beginScopeResync();
        return;
      }
      const generation = ticketGenerationRef.current;
      inFlight = true;
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const next = await sendSupportTicket(
          { action: "status", key },
          { signal: controller.signal, timeoutMs: LOOKUP_TIMEOUT_MS },
        );
        if (!alive || controller.signal.aborted) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const accepted = applyTicket(next, { expectedId: pollTicketId });
        if (!accepted) return;
        pinAcceptedTicket(next, key);
        completePendingCreate(key);
        settleStopPending(next);
        setTicketError(null);
        setTicketRecoveryRequired(false);
        if (canClearKeyForTicket(next)) clearKeyIfCurrent(key, generation);
        if (
          !isHostPendingState(next.hostState) &&
          hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
          readSupportKey() === key
        ) {
          setTicketRecoveryRequired(true);
        }
      } catch (error: unknown) {
        if (!alive || controller.signal.aborted || isAbortedError(error)) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const status = errorStatus(error);
        // Periodic poll errors stay visible and recoverable; a late 404 keeps
        // the retained key and displayed ticket instead of discarding them.
        setTicketError(
          status === 404 || status === 400
            ? copy.supportErrMissing
            : supportErrorMessage(error),
        );
        setTicketRecoveryRequired(true);
      } finally {
        if (pollAbortRef.current === controller) pollAbortRef.current = null;
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
      pollAbortRef.current?.abort();
    };
  }, [
    supportEnabled,
    pollTicketId,
    applyTicket,
    beginScopeResync,
    canClearKeyForTicket,
    clearKeyIfCurrent,
    completePendingCreate,
    copy,
    copy.supportErrMissing,
    handleScopeDrift,
    isCurrentScope,
    pinAcceptedTicket,
    settleStopPending,
  ]);

  // Countdown ticker for ticket expiry display only.
  useEffect(() => {
    if (!supportEnabled || !supportTicket) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [supportEnabled, supportTicket]);

  const selectFruit = (fruitId: FruitId) => {
    if (topicLocked) return;
    if (fruitId === selectedFruit) return;
    setSelectedFruit(fruitId);
    setConsent((current) => changeCustomerTopic(current, selectedFruit, fruitId));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
  };

  const togglePermission = (key: PermissionKey) => {
    if (formLocked) return;
    setConsent((current) => toggleCustomerPermission(current, key));
    if (activeRequest) {
      setRequestDetailsOpen(false);
      setRequestNotice("changed");
    } else {
      setRequestNotice(null);
    }
  };

  const handleRequestClick = () => {
    const now = Date.now();
    if (activeRequest && requestDetailsOpen) {
      setRequestDetailsOpen(false);
      return;
    }
    setRequestNotice(null);
    setConsent((current) => {
      const base =
        current.request && isCustomerRequestExpired(current.request, now)
          ? expireCustomerConsent(current, now)
          : current;
      return base.request ? base : beginCustomerRequest(base, displayedFruit, now);
    });
    setRequestDetailsOpen(true);
  };

  const handleCancelRequest = () => {
    setConsent((current) => cancelCustomerRequest(current));
    setRequestDetailsOpen(false);
    setRequestNotice("cancelled");
  };

  const handleResetPermissions = () => {
    if (formLocked) return;
    setConsent((current) => invalidateCustomerConsent(current));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
  };

  const recoverFromMutationFailure = async (error: unknown) => {
    setTicketError(supportErrorMessage(error));
    const latest = latestTicketRef.current;
    const key = readSupportKey();
    const pinned = pinnedTicketRef.current;
    if (latest != null && (!pinned || pinned.id !== latest.id || pinned.key !== key)) {
      beginScopeResync();
      return;
    }
    if (!key) {
      setTicketRecoveryRequired(false);
      return;
    }
    // Never replay a mutation blindly. Re-read the existing key, suppress any
    // stale response by version, and keep controls locked until resolved.
    abortInFlightStatus();
    setTicketRecoveryRequired(true);
    setRefreshBusy(true);
    try {
      const result = await refreshExistingStatus();
      if (result === "resolved") {
        setTicketRecoveryRequired(false);
        releaseScopeSync();
      } else if (
        result === "missing" &&
        pendingCreateRef.current == null &&
        latestTicketRef.current == null
      ) {
        const currentKey = readSupportKey();
        if (!currentKey) syncStopEvidence(null);
        if (!currentKey || clearKeyIfCurrent(currentKey, ticketGenerationRef.current)) {
          setTicketRecoveryRequired(false);
          releaseScopeSync();
        } else {
          setTicketRecoveryRequired(true);
        }
      } else if (result !== "aborted") {
        setTicketRecoveryRequired(true);
      }
    } finally {
      if (mountedRef.current) setRefreshBusy(false);
    }
  };

  const handleSupportSubmit = async () => {
    if (
      !supportEnabled ||
      scopeSyncPendingRef.current ||
      createBusy ||
      issueBusy ||
      revokeBusy ||
      cancelBusy ||
      refreshBusy ||
      restoreBusy ||
      ticketBlocksNew ||
      hasUnconfirmedHostStop(stopEvidenceRef.current, readSupportKey())
    ) {
      return;
    }
    if (ticketRecoveryRequired && pendingCreateRef.current == null) return;
    setTicketError(null);

    const existingPending = pendingCreateRef.current;
    const authoritativeKey = readSupportKey();
    const latest = latestTicketRef.current;
    const pinned = pinnedTicketRef.current;
    if (existingPending) {
      const pinMatches =
        latest == null
          ? pinned == null || pinned.key === authoritativeKey
          : pinned != null && pinned.id === latest.id && pinned.key === authoritativeKey;
      if (
        authoritativeKey == null ||
        existingPending.key !== authoritativeKey ||
        !pinMatches
      ) {
        beginScopeResync();
        return;
      }
    } else if (latest != null) {
      if (!pinned || pinned.id !== latest.id) {
        beginScopeResync();
        return;
      }
      if (authoritativeKey != null && pinned.key !== authoritativeKey) {
        beginScopeResync();
        return;
      }
    } else if (pinned != null && authoritativeKey != null && pinned.key !== authoritativeKey) {
      beginScopeResync();
      return;
    }
    abortInFlightStatus();
    let pending: PendingCreate;
    if (existingPending) {
      // Retry with the original key and payload so the create stays idempotent.
      pending = existingPending;
    } else {
      let key: string;
      try {
        key = ensureSupportKey();
      } catch (error: unknown) {
        setTicketError(supportErrorMessage(error));
        return;
      }
      if (latestTicketRef.current) clearTicket();
      pending = {
        key,
        payload: {
          action: "create",
          key,
          topic: selectedFruit,
          name: "",
          note: "",
          agentCode: "",
        },
        generation: 0,
      };
    }
    ticketGenerationRef.current += 1;
    const generation = ticketGenerationRef.current;
    pending = { ...pending, generation };
    pendingCreateRef.current = pending;
    setPendingCreateRetry(true);
    setCreateBusy(true);
    const controller = new AbortController();
    mutationControllersRef.current.add(controller);
    try {
      const created = await sendSupportTicket(pending.payload, {
        signal: controller.signal,
        timeoutMs: MUTATION_TIMEOUT_MS,
      });
      if (controller.signal.aborted) return;
      if (!isCurrentScope(pending.key, generation, controller.signal)) {
        handleScopeDrift(pending.key, generation, controller.signal);
        return;
      }
      const accepted = applyTicket(created);
      if (!accepted) return;
      pinAcceptedTicket(created, pending.key);
      completePendingCreate(pending.key);
      settleStopPending(created);
      setTicketRecoveryRequired(false);
      if (canClearKeyForTicket(created)) clearKeyIfCurrent(pending.key, generation);
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      if (!isCurrentScope(pending.key, generation, controller.signal)) {
        handleScopeDrift(pending.key, generation, controller.signal);
        return;
      }
      if (isAbortedError(error)) return;
      const status = errorStatus(error);
      if (status === 400 || status === 429) {
        completePendingCreate(pending.key);
      }
      await recoverFromMutationFailure(error);
    } finally {
      mutationControllersRef.current.delete(controller);
      if (mountedRef.current) setCreateBusy(false);
    }
  };

  const handleIssueConsent = async () => {
    if (
      !supportEnabled ||
      scopeSyncPendingRef.current ||
      issueBusy ||
      createBusy ||
      revokeBusy ||
      cancelBusy ||
      refreshBusy ||
      ticketRecoveryRequired
    ) {
      return;
    }
    const current = latestTicketRef.current;
    const now = Date.now();
    if (
      !current ||
      supportTicket == null ||
      supportTicket.id !== current.id ||
      !canIssueConsent(current, now, hostStopPendingRef.current || current.hostState === "stopping")
    ) {
      return;
    }
    const key = pinnedKeyFor(current.id);
    if (!key) {
      setTicketError(copy.supportErrConflict);
      beginScopeResync();
      return;
    }
    const generation = ticketGenerationRef.current;
    const cancelIntent = cancelIntentRef.current;
    setTicketError(null);
    abortInFlightStatus();
    setIssueBusy(true);
    const controller = new AbortController();
    mutationControllersRef.current.add(controller);
    consentControllersRef.current.add(controller);
    const task = enqueueConsentTask(async () => {
      try {
        if (cancelIntentRef.current !== cancelIntent) return;
        if (scopeSyncPendingRef.current) return;
        if (pinnedKeyFor(current.id) !== key) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const issued = await sendSupportTicket(
          {
            action: "issue",
            key,
            topic: current.topic,
            permissions: toSupportPermissions(permissions),
            version: current.version,
            ownerId: current.ownerId,
          },
          { signal: controller.signal, timeoutMs: MUTATION_TIMEOUT_MS },
        );
        if (controller.signal.aborted) return;
        if (cancelIntentRef.current !== cancelIntent) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        if (!isAcceptedGrant(current, issued, Date.now())) {
          setTicketError(copy.supportErrConflict);
          setTicketRecoveryRequired(true);
          return;
        }
        const outcome = classifyTicketReply(
          latestTicketRef.current,
          { id: current.id, ownerId: current.ownerId, topic: current.topic },
          issued,
        );
        if (outcome === "conflict") {
          setTicketError(copy.supportErrConflict);
          setTicketRecoveryRequired(true);
          return;
        }
        if (outcome === "apply") {
          const accepted = applyTicket(issued, {
            expectedId: current.id,
            expectedOwnerId: current.ownerId,
            expectedTopic: current.topic,
          });
          if (!accepted) {
            const latest = latestTicketRef.current;
            if (!latest || latest.id !== current.id || !sameTicketSnapshot(latest, issued)) {
              setTicketError(copy.supportErrConflict);
              setTicketRecoveryRequired(true);
              return;
            }
          }
        }
        const applied = outcome === "apply" ? issued : (latestTicketRef.current ?? issued);
        pinAcceptedTicket(applied, key);
        // Consent is only positive when the server explicitly reports it.
        if (applied.consentState === "granted") setHandoffNotice(false);
        settleStopPending(applied);
        if (canClearKeyForTicket(applied)) clearKeyIfCurrent(key, generation);
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        if (isAbortedError(error)) return;
        if (cancelIntentRef.current !== cancelIntent) return;
        await recoverFromMutationFailure(error);
      } finally {
        mutationControllersRef.current.delete(controller);
        consentControllersRef.current.delete(controller);
      }
    });
    try {
      await task;
    } finally {
      if (mountedRef.current) setIssueBusy(false);
    }
  };

  const handleRevokeConsent = async () => {
    if (
      !supportEnabled ||
      scopeSyncPendingRef.current ||
      revokeBusy ||
      createBusy ||
      cancelBusy ||
      refreshBusy ||
      revokeQueuedRef.current
    ) {
      return;
    }
    const current = latestTicketRef.current;
    if (!current || isTerminalTicketState(current.state) || !hasOwner(current)) return;
    const targetTicketId = current.id;
    const targetOwnerId = current.ownerId as string;
    const key = pinnedKeyFor(current.id);
    if (!key) {
      setTicketError(copy.supportErrConflict);
      beginScopeResync();
      return;
    }
    const generation = ticketGenerationRef.current;
    const cancelIntent = cancelIntentRef.current;
    revokeQueuedRef.current = true;
    setTicketError(null);
    abortInFlightStatus();
    setRevokeBusy(true);
    const controller = new AbortController();
    mutationControllersRef.current.add(controller);
    consentControllersRef.current.add(controller);
    const task = enqueueConsentTask(async () => {
      let revokeSent = false;
      try {
        if (cancelIntentRef.current !== cancelIntent) return;
        // Re-read the latest server state for the same ticket and owner first.
        const fresh = await sendSupportTicket(
          { action: "status", key },
          { signal: controller.signal, timeoutMs: LOOKUP_TIMEOUT_MS },
        );
        if (controller.signal.aborted) return;
        if (cancelIntentRef.current !== cancelIntent) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        if (fresh.id !== targetTicketId) return;
        if (!applyTicket(fresh, { expectedId: targetTicketId })) return;
        pinAcceptedTicket(fresh, key);
        settleStopPending(fresh);
        if (canClearKeyForTicket(fresh)) {
          if (
            !clearKeyIfCurrent(key, generation) &&
            hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
            readSupportKey() === key
          ) {
            setTicketRecoveryRequired(true);
          }
          return;
        }
        if (!shouldSendRevoke(targetTicketId, targetOwnerId, fresh, Date.now())) return;
        const latest = latestTicketRef.current;
        if (
          !latest ||
          latest.id !== fresh.id ||
          latest.version !== fresh.version ||
          latest.ownerId !== fresh.ownerId ||
          latest.topic !== fresh.topic
        ) {
          return;
        }
        if (cancelIntentRef.current !== cancelIntent) return;
        if (scopeSyncPendingRef.current) return;
        if (pinnedKeyFor(fresh.id) !== key) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        // A live host may owe a stop receipt even when a revoke response is
        // lost; pin the same-key evidence before sending the revoke.
        if (requiresHostStopOnCancel(fresh.hostState)) {
          syncStopEvidence({ key, ticketId: fresh.id });
        }
        revokeSent = true;
        const revoked = await sendSupportTicket(
          {
            action: "revoke",
            key,
            version: fresh.version,
            ownerId: fresh.ownerId,
          },
          { signal: controller.signal, timeoutMs: MUTATION_TIMEOUT_MS },
        );
        if (controller.signal.aborted) return;
        if (cancelIntentRef.current !== cancelIntent) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        const after = latestTicketRef.current;
        const outcome = classifyTicketReply(
          after,
          { id: fresh.id, ownerId: fresh.ownerId, topic: fresh.topic },
          revoked,
        );
        if (outcome === "conflict") {
          setTicketError(copy.supportErrConflict);
          setTicketRecoveryRequired(true);
          return;
        }
        if (outcome === "apply") {
          const accepted = applyTicket(revoked, {
            expectedId: targetTicketId,
            expectedOwnerId: targetOwnerId,
            expectedTopic: fresh.topic,
          });
          if (!accepted) {
            const latestNow = latestTicketRef.current;
            if (
              !latestNow ||
              latestNow.id !== fresh.id ||
              !sameTicketSnapshot(latestNow, revoked)
            ) {
              setTicketError(copy.supportErrConflict);
              setTicketRecoveryRequired(true);
              return;
            }
          }
        }
        const applied = outcome === "apply" ? revoked : (latestTicketRef.current ?? revoked);
        settleStopPending(applied);
        if (canClearKeyForTicket(applied)) {
          if (
            !clearKeyIfCurrent(key, generation) &&
            hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
            readSupportKey() === key
          ) {
            setTicketRecoveryRequired(true);
          }
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        if (!isCurrentScope(key, generation, controller.signal)) {
          handleScopeDrift(key, generation, controller.signal);
          return;
        }
        if (isAbortedError(error)) return;
        if (cancelIntentRef.current !== cancelIntent) return;
        if (revokeSent) {
          stopFailureRecoveryRef.current = true;
          try {
            await recoverFromMutationFailure(error);
          } finally {
            stopFailureRecoveryRef.current = false;
          }
        } else {
          await recoverFromMutationFailure(error);
        }
      } finally {
        mutationControllersRef.current.delete(controller);
        consentControllersRef.current.delete(controller);
      }
    });
    try {
      await task;
    } finally {
      revokeQueuedRef.current = false;
      if (mountedRef.current) setRevokeBusy(false);
    }
  };

  const handleCancelTicket = async () => {
    if (!supportEnabled || scopeSyncPendingRef.current || cancelBusy) return;
    const current = latestTicketRef.current;
    if (!current || isTerminalTicketState(current.state)) return;
    const key = pinnedKeyFor(current.id);
    if (!key) {
      setTicketError(copy.supportErrConflict);
      beginScopeResync();
      return;
    }
    const generation = ticketGenerationRef.current;
    // Cancel intent immediately invalidates any in-flight issue/revoke reply.
    cancelIntentRef.current += 1;
    for (const consentController of consentControllersRef.current) {
      consentController.abort();
    }
    setTicketError(null);
    abortInFlightStatus();
    // Stop intent wins even if another mutation is unresponsive. Pending stop
    // intent stays separate from stop evidence: only a genuine prior host
    // lifecycle creates evidence, while preexisting known evidence is preserved.
    cancelInFlightRef.current = true;
    if (requiresHostStopOnCancel(current.hostState)) {
      setStopPending(true);
      syncStopEvidence({ key, ticketId: current.id });
    }
    setCancelBusy(true);
    const controller = new AbortController();
    mutationControllersRef.current.add(controller);
    try {
      const cancelled = await sendSupportTicket(
        { action: "cancel", key },
        { signal: controller.signal, timeoutMs: MUTATION_TIMEOUT_MS },
      );
      if (controller.signal.aborted) return;
      if (!isCurrentScope(key, generation, controller.signal)) {
        handleScopeDrift(key, generation, controller.signal);
        return;
      }
      const accepted = applyTicket(cancelled, { expectedId: current.id });
      if (!accepted) return;
      pinAcceptedTicket(cancelled, key);
      settleStopPending(cancelled);
      // Preserve the key while a host stop receipt is still pending.
      if (canClearKeyForTicket(cancelled)) clearKeyIfCurrent(key, generation);
      if (
        !isHostPendingState(cancelled.hostState) &&
        hasUnconfirmedHostStop(stopEvidenceRef.current, key) &&
        readSupportKey() === key
      ) {
        setTicketRecoveryRequired(true);
      }
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      if (!isCurrentScope(key, generation, controller.signal)) {
        handleScopeDrift(key, generation, controller.signal);
        return;
      }
      if (isAbortedError(error)) return;
      stopFailureRecoveryRef.current = true;
      try {
        await recoverFromMutationFailure(error);
      } finally {
        stopFailureRecoveryRef.current = false;
      }
    } finally {
      cancelInFlightRef.current = false;
      mutationControllersRef.current.delete(controller);
      if (mountedRef.current) setCancelBusy(false);
    }
  };

  const handleRefreshStatus = async () => {
    if (refreshBusy || createBusy) return;
    abortInFlightStatus();
    setRefreshBusy(true);
    try {
      const result = await refreshExistingStatus();
      if (result === "aborted") return;
      if (result === "failed") {
        setTicketError(copy.supportErrGeneric);
        setTicketRecoveryRequired(true);
      } else if (result === "missing") {
        setTicketError(copy.supportErrMissing);
        if (pendingCreateRef.current != null || latestTicketRef.current != null) {
          setTicketRecoveryRequired(true);
        } else {
          const key = readSupportKey();
          if (!key) syncStopEvidence(null);
          if (!key || clearKeyIfCurrent(key, ticketGenerationRef.current)) {
            setTicketRecoveryRequired(false);
            releaseScopeSync();
          } else {
            setTicketRecoveryRequired(true);
          }
        }
      } else if (result === "pending") {
        setTicketError(null);
        setTicketRecoveryRequired(true);
      } else {
        setTicketError(null);
        setTicketRecoveryRequired(false);
        releaseScopeSync();
      }
    } finally {
      if (mountedRef.current) setRefreshBusy(false);
    }
  };

  const handlePortalLink = (event: MouseEvent<HTMLAnchorElement>) => {
    setConsent((current) => invalidateCustomerConsent(current));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
    if (!onSupport) return;
    event.preventDefault();
    onSupport(displayedFruit, lang);
  };

  const handleSkipLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!embedded) return;
    event.preventDefault();
    document.getElementById("cc-main")?.focus();
  };

  return (
    <div
      className="rete-public customer-client"
      data-testid="customer-client-view"
      data-connection={supportEnabled ? "connected" : "disconnected"}
      data-support-enabled={supportEnabled ? "true" : "false"}
      data-theme={theme}
      lang={lang}
    >
      <a className="cc-skip-link" href="#cc-main" onClick={handleSkipLink}>
        {copy.skipToContent}
      </a>

      <header className="cc-topbar">
        <div className="cc-brand">
          <span className="cc-brand-mark" aria-hidden="true">
            <BrandMarkIcon />
          </span>
          <span className="cc-brand-word">{BRAND_NAME}</span>
          <span className="cc-brand-suffix">{copy.brandSuffix}</span>
        </div>

        <div className="cc-topbar-actions">
          <button
            type="button"
            className="cc-lang-toggle"
            data-testid="customer-lang-toggle"
            lang={lang === "ko" ? "en" : "ko"}
            aria-label={`${copy.languageLabel}: ${lang === "ko" ? "English" : "한국어"}`}
            title={`${copy.languageLabel}: ${lang === "ko" ? "English" : "한국어"}`}
            onClick={() => setLang(lang === "ko" ? "en" : "ko")}
          >
            <LanguageIcon />
          </button>

          <button
            type="button"
            className="cc-lang-toggle"
            data-testid="customer-theme-toggle"
            aria-label={`${copy.themeLabel}: ${copy.themeNames[theme === "dark" ? "light" : "dark"]}`}
            title={`${copy.themeLabel}: ${copy.themeNames[theme === "dark" ? "light" : "dark"]}`}
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </button>

          <a
            className="cc-return"
            href={portalLink("support", displayedFruit, lang)}
            data-testid="customer-return-support"
            aria-label={copy.backToSupport}
            title={copy.backToSupport}
            onClick={handlePortalLink}
          >
            <ArrowLeftIcon />
            <span>{copy.backToSupport}</span>
          </a>
        </div>
      </header>

      <main id="cc-main" className="cc-main" tabIndex={-1}>
        <section className="cc-window" aria-labelledby="cc-title">
          <header className="cc-titlebar">
            <div className="cc-title-group">
              <span className="cc-app-icon" aria-hidden="true">
                <BrandMarkIcon />
              </span>
              <div className="cc-title-copy">
                <h1 id="cc-title">{copy.title}</h1>
                <div
                  className="cc-status"
                  role="status"
                  data-testid="customer-client-status"
                  data-state={statusView.state}
                >
                  <span className="cc-status-dot" aria-hidden="true" />
                  <span className="cc-status-label">{statusView.label}</span>
                  <span className="cc-status-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="cc-status-detail">{statusView.detail}</span>
                </div>
              </div>
            </div>
            <span className="cc-mode-chip">{copy.webChip}</span>
          </header>

          <section
            className="cc-topics"
            aria-labelledby="cc-topics-title"
            data-testid="customer-client-fruit-picker"
          >
            <div className="cc-section-head">
              <div>
                <h2 id="cc-topics-title">{copy.topicsTitle}</h2>
                <p className="cc-section-desc">
                  {supportEnabled ? copy.topicsDescConnected : copy.topicsDesc}
                </p>
              </div>
              <span className="cc-badge cc-badge--blue">
                {supportEnabled ? copy.topicsBadgeConnected : copy.topicsBadge}
              </span>
            </div>

            <div className="cc-fruit-grid" role="group" aria-labelledby="cc-topics-title">
              {FRUIT_IDS.map((fruitId) => {
                const fruit = copy.fruits[fruitId];
                const isSelected = displayedFruit === fruitId;
                return (
                  <button
                    key={fruitId}
                    type="button"
                    className="cc-fruit"
                    data-fruit={fruitId}
                    data-testid={`client-fruit-${fruitId}`}
                    aria-pressed={isSelected}
                    aria-label={copy.fruitAria(fruit.name, fruit.headline)}
                    disabled={topicLocked}
                    onClick={() => selectFruit(fruitId)}
                  >
                    {isSelected && (
                      <span className="cc-fruit-check" aria-hidden="true">
                        <CheckIcon />
                      </span>
                    )}
                    <span className="cc-fruit-icon" aria-hidden="true">
                      <FruitIllustration fruit={fruitId} className="cc-fruit-svg" />
                    </span>
                    <span className="cc-fruit-copy">
                      <span className="cc-fruit-name">{fruit.name}</span>
                      <span className="cc-fruit-headline">{fruit.headline}</span>
                      <span className="cc-fruit-hint">
                        <span
                          className="cc-fruit-dot"
                          style={{ backgroundColor: FRUIT_ACCENTS[fruitId] }}
                          aria-hidden="true"
                        />
                        {fruit.hint}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <div className="cc-split">
            <div className="cc-pane cc-pane-left">
              <section className="cc-request" aria-labelledby="cc-request-title">
                <div className="cc-panel-head">
                  <h2 className="cc-panel-title" id="cc-request-title">
                    <UnplugIcon />
                    <span>{copy.requestTitle}</span>
                  </h2>
                  <span
                    className={
                      supportEnabled
                        ? "cc-badge cc-badge--blue"
                        : "cc-badge cc-badge--yellow"
                    }
                  >
                    {supportEnabled
                      ? stopEvidencePending
                        ? copy.requestButtonHostPending
                        : supportTicket
                          ? copy.ticketStateLabels[supportTicket.state]
                          : copy.requestReadyBadge
                      : copy.requestUnavailable}
                  </span>
                </div>
                <div className="cc-request-topic" aria-live="polite">
                  <span className="cc-inline-fruit" aria-hidden="true">
                    <FruitIllustration fruit={displayedFruit} className="cc-fruit-svg" />
                  </span>
                  <span>
                    {copy.selectedTopicPrefix}: <strong>{topic.name}</strong> · {topic.headline}
                  </span>
                </div>
                <button
                  type="button"
                  className="cc-request-btn"
                  data-testid="customer-client-submit-ticket"
                  data-available={supportEnabled ? "true" : "false"}
                  aria-expanded={
                    supportEnabled
                      ? supportTicket != null || ticketError != null || ticketRecoveryRequired
                      : requestAlertVisible
                  }
                  aria-controls={supportEnabled ? "cc-ticket-details" : "cc-request-details"}
                  disabled={supportEnabled ? !canCreateTicket : false}
                  onClick={
                    supportEnabled ? () => void handleSupportSubmit() : handleRequestClick
                  }
                >
                  <span>
                    {supportEnabled
                      ? stopEvidencePending
                        ? copy.requestButtonHostPending
                        : ticketLive
                          ? copy.requestButtonPending
                          : ticketBlocksNew
                            ? copy.requestButtonHostPending
                            : createBusy
                              ? copy.requestSending
                              : supportTicket
                                ? copy.requestButtonNew(topic.name)
                                : copy.requestButtonReady(topic.name)
                      : copy.requestButton(topic.name)}
                  </span>
                  <ArrowRightIcon />
                </button>
                {!supportEnabled && requestAlertVisible && (
                  <div
                    className="cc-request-alert"
                    id="cc-request-details"
                    role="status"
                    data-testid="customer-client-request-status"
                    data-notice={requestNotice ?? (activeRequest ? "draft" : "idle")}
                  >
                    <UnplugIcon />
                    <div className="cc-request-alert-body">
                      <span>{requestAlertMessage}</span>
                      {activeRequest && (
                        <>
                          <span
                            className="cc-request-consent"
                            data-testid="customer-client-request-consent"
                          >
                            {copy.requestAttachedPrefix}:{" "}
                            <strong>
                              {attachedPermissionLabels.length > 0
                                ? attachedPermissionLabels.join(" · ")
                                : copy.requestNoPermissionsAttached}
                            </strong>
                          </span>
                          <span className="cc-request-expiry">{copy.requestLocalExpiry}</span>
                          <button
                            type="button"
                            className="cc-request-cancel"
                            data-testid="customer-request-cancel"
                            onClick={handleCancelRequest}
                          >
                            {copy.requestCancelLabel}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}
                {supportEnabled && (ticketError || supportTicket || ticketRecoveryRequired) && (
                  <div
                    className="cc-ticket"
                    id="cc-ticket-details"
                    data-testid="customer-support-ticket"
                    data-state={supportTicket?.state ?? "none"}
                    data-host-state={hostState}
                    data-consent-state={effectiveConsentState}
                  >
                    {ticketError && (
                      <p
                        className="cc-ticket-error"
                        role="alert"
                        data-testid="customer-ticket-error"
                      >
                        {ticketError}
                      </p>
                    )}
                    {supportTicket ? (
                      <>
                        <div className="cc-ticket-head">
                          <span className="cc-ticket-title">{copy.ticketTitle}</span>
                          <span
                            className={
                              ticketTerminal
                                ? "cc-badge"
                                : "cc-badge cc-badge--blue"
                            }
                            data-testid="customer-ticket-state"
                            data-state={supportTicket.state}
                          >
                            {copy.ticketStateLabels[supportTicket.state]}
                          </span>
                        </div>
                        <p className="cc-ticket-detail" data-testid="customer-ticket-detail">
                          {copy.ticketStateDetails[supportTicket.state]}
                        </p>
                        <div className="cc-ticket-meta">
                          <div
                            className="cc-ticket-meta-row"
                            data-testid="customer-ticket-host"
                            data-host-state={hostState}
                          >
                            <span className="cc-ticket-meta-label">{copy.hostLabel}</span>
                            <span className="cc-ticket-meta-value">
                              {copy.hostStateLabels[hostState]}
                            </span>
                          </div>
                          <div
                            className="cc-ticket-meta-row"
                            data-testid="customer-ticket-consent"
                            data-consent-state={effectiveConsentState}
                          >
                            <span className="cc-ticket-meta-label">{copy.consentLabel}</span>
                            <span className="cc-ticket-meta-value">
                              {copy.consentStateLabels[effectiveConsentState]}
                            </span>
                          </div>
                        </div>
                        {ticketTerminal && hostPending && supportTicket.state === "cancelled" && (
                          <p
                            className="cc-ticket-pending"
                            role="status"
                            data-testid="customer-ticket-host-pending"
                          >
                            {copy.ticketHostPendingCancel}
                          </p>
                        )}
                        {ticketLive && hostStopPending && (
                          <p
                            className="cc-ticket-pending"
                            role="status"
                            data-testid="customer-ticket-stop-pending"
                          >
                            {copy.ticketStopPending}
                          </p>
                        )}
                        {!ticketTerminal && (
                          <p
                            className="cc-ticket-expiry"
                            data-testid="customer-ticket-expiry"
                            data-expired={ticketExpired ? "true" : "false"}
                          >
                            {ticketExpired
                              ? copy.ticketExpiredNow
                              : copy.ticketRemaining(
                                  formatRemaining(supportTicket.expiresAt - nowMs, lang),
                                )}
                          </p>
                        )}
                        {handoffNotice && ticketLive && (
                          <p
                            className="cc-ticket-handoff"
                            role="status"
                            data-testid="customer-ticket-handoff"
                          >
                            {copy.ticketHandoffNotice}
                          </p>
                        )}
                        {ticketLive && hasOwner(supportTicket) && !consentActive && (
                          <p
                            className="cc-ticket-consent-required"
                            data-testid="customer-ticket-consent-required"
                          >
                            {copy.ticketConsentRequired}
                          </p>
                        )}
                        {ticketLive && (
                          <div className="cc-ticket-actions" data-testid="customer-ticket-consent-actions">
                            <button
                              type="button"
                              className="cc-ticket-action cc-ticket-action--primary"
                              data-testid="customer-consent-issue"
                              disabled={formLocked || !issueAllowed}
                              onClick={() => void handleIssueConsent()}
                            >
                              {issueBusy
                                ? copy.grantingConsent
                                : handoffNotice
                                  ? copy.confirmConsent
                                  : consentActive
                                    ? copy.updateConsent
                                    : copy.grantConsent}
                            </button>
                            {(consentActive || issueBusy || revokeBusy) && (
                              <button
                                type="button"
                                className="cc-ticket-action"
                                data-testid="customer-consent-revoke"
                                disabled={revokeBusy || createBusy}
                                onClick={() => void handleRevokeConsent()}
                              >
                                {revokeBusy ? copy.revokingConsent : copy.revokeConsent}
                              </button>
                            )}
                          </div>
                        )}
                        {ticketLive && (
                          <button
                            type="button"
                            className="cc-ticket-cancel"
                            data-testid="customer-ticket-cancel"
                            disabled={cancelBusy}
                            onClick={() => void handleCancelTicket()}
                          >
                            {cancelBusy ? copy.cancellingTicket : copy.cancelTicket}
                          </button>
                        )}
                      </>
                    ) : null}
                    {ticketRecoveryRequired && (
                      <div
                        className="cc-ticket-recovery"
                        role="status"
                        data-testid="customer-ticket-recovery"
                      >
                        <p className="cc-ticket-recovery-hint">{copy.ticketRecoveryHint}</p>
                        <button
                          type="button"
                          className="cc-ticket-action"
                          data-testid="customer-ticket-refresh"
                          disabled={refreshBusy}
                          onClick={() => void handleRefreshStatus()}
                        >
                          {refreshBusy ? copy.refreshingStatus : copy.refreshStatus}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>

            </div>

            <section
              className="cc-pane cc-pane-right cc-permissions"
              aria-labelledby="cc-permissions-title"
              data-testid="customer-permissions"
              data-granted={supportEnabled && consentActive ? "true" : "false"}
              data-consent-state={effectiveConsentState}
            >
              <div className="cc-panel-head cc-permissions-head">
                <h2 className="cc-panel-title" id="cc-permissions-title">
                  <ShieldIcon />
                  <span>{copy.permissionsTitle}</span>
                </h2>
                <span
                  className={
                    supportEnabled && consentActive
                      ? "cc-badge cc-badge--blue"
                      : "cc-badge"
                  }
                >
                  {permissionBadgeLabel}
                </span>
              </div>

              {supportEnabled && grantedTicketLabels.length > 0 && (
                <p className="cc-granted" data-testid="customer-granted-permissions">
                  <span className="cc-granted-dot cc-granted-dot--on" aria-hidden="true" />
                  <span>{`${copy.grantedForTicketPrefix}: ${grantedTicketLabels.join(" · ")}`}</span>
                </p>
              )}

              <div className="cc-perm-list">
                {PERMISSION_KEYS.map((key) => {
                  const item = copy.permissions[key];
                  const checked = permissions[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      className="cc-perm"
                      data-testid={`customer-perm-${key}`}
                      disabled={formLocked}
                      onClick={() => togglePermission(key)}
                    >
                      <span className="cc-perm-icon" aria-hidden="true">
                        <PermissionIcon id={key} />
                      </span>
                      <span className="cc-perm-copy">
                        <span className="cc-perm-label">{item.label}</span>
                      </span>
                      <span className="cc-switch" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>

              {selectedPermissionLabels.length > 0 && (
                <div className="cc-perm-reset-row">
                  <button
                    type="button"
                    className="cc-perm-reset"
                    data-testid="customer-perm-reset"
                    disabled={formLocked}
                    onClick={handleResetPermissions}
                  >
                    <RefreshIcon />
                    <span>{copy.resetPermissions}</span>
                  </button>
                </div>
              )}

            </section>
          </div>

          <footer className="cc-window-footer">
            <div className="cc-footer-meta">
              <span>{copy.footerProduct}</span>
              <span className="cc-footer-dot" aria-hidden="true" />
              <span>{supportEnabled ? copy.footerStateConnected : copy.footerState}</span>
            </div>
          </footer>
        </section>
      </main>
    </div>
  );
}
