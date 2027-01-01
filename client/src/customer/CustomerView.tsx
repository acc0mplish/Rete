import { useEffect, useState, type MouseEvent } from "react";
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
  readKey as readSupportKey,
  ticket as sendSupportTicket,
  type Permissions as SupportPermissions,
  type Ticket as SupportTicket,
} from "../lib/supportTicket.ts";

const BRAND_NAME = brandDisplayName(FALLBACK_PRODUCT_NAME);

type Lang = "ko" | "en";
type Theme = "dark" | "light";
type FruitId = "apple" | "banana" | "peach" | "grape" | "pineapple";
type PermissionKey = CustomerPermissionKey;
type RequestNotice = "expired" | "cancelled" | "changed" | null;
type SupportTicketState = SupportTicket["state"];

const FRUIT_IDS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PERMISSION_KEYS = CUSTOMER_PERMISSION_KEYS;

function isTerminalTicket(state: SupportTicketState): boolean {
  return state === "cancelled" || state === "closed" || state === "expired";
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
  ticketTitle: string;
  ticketIdle: string;
  ticketRemaining: (remaining: string) => string;
  ticketExpiredNow: string;
  ticketTerminalHint: string;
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
    statusLabel: "연결되지 않음",
    statusDetail: "신뢰할 수 있는 백엔드가 아직 연결되지 않았습니다.",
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
      "연결 전 미리 고르는 항목이며, 아직 허용된 권한은 없습니다. 실제 허용은 상담원 연결 후에 이루어집니다.",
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
    footerState: "백엔드 연결 없음",
    footerStateConnected: "지원 서비스 연결됨",
    statusConnected: "연결됨",
    statusReadyDetail: "도움 요청을 보낼 수 있습니다.",
    topicsBadgeConnected: "1단계",
    topicsDescConnected:
      "도움 유형을 선택한 뒤 지원 요청을 보내세요. 상담원이 요청을 확인하면 상태가 바뀝니다.",
    ticketStateLabels: {
      waiting: "상담원 대기 중",
      assigned: "상담원 배정됨",
      active: "지원 진행 중",
      cancelled: "취소됨",
      closed: "종료됨",
      expired: "만료됨",
    },
    ticketStateDetails: {
      waiting: "상담원이 요청을 확인하면 상태가 바뀝니다.",
      assigned: "상담원이 배정되었습니다. 상담이 시작되면 동의한 권한만 공유됩니다.",
      active: "상담원이 연결되었습니다. 동의한 권한만 이 요청에 적용됩니다.",
      cancelled: "지원 요청을 취소했습니다.",
      closed: "지원 요청이 종료되었습니다.",
      expired: "지원 요청이 만료되었습니다.",
    },
    ticketTitle: "지원 요청 상태",
    ticketIdle: "아직 진행 중인 지원 요청이 없습니다.",
    ticketRemaining: (remaining) => `요청 만료까지 ${remaining}`,
    ticketExpiredNow: "지원 요청이 만료되었습니다.",
    ticketTerminalHint: "새 도움 요청을 보내면 새 티켓이 만들어집니다.",
    requestReadyBadge: "요청 가능",
    requestReadyDesc:
      "도움 요청을 보내면 상담원이 요청을 확인합니다. 직접 선택한 권한만 이 요청에 동의되며 자동으로 허용되는 권한은 없습니다.",
    requestButtonReady: (fruitName) => `${fruitName} · 도움 요청 보내기`,
    requestButtonNew: (fruitName) => `${fruitName} · 새 도움 요청 보내기`,
    requestButtonPending: "지원 요청 진행 중",
    requestSending: "요청 보내는 중…",
    cancelTicket: "요청 취소",
    cancellingTicket: "취소 중…",
    permissionsBadgeGranted: "동의됨",
    permissionsConnectedDesc:
      "권한은 이 티켓에 대해 직접 동의해야 하며 동의 없이 자동으로 허용되지 않습니다. 상담원이 요청을 시작하려면 화면 보기 동의가 필요합니다.",
    permissionsConnectedNote:
      "권한을 바꾸면 새 요청에 변경한 권한이 반영됩니다. 상담원이 다른 상담원에게 넘기면 동의가 초기화됩니다.",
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
    statusLabel: "Disconnected",
    statusDetail: "No trusted backend is connected yet.",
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
      "Preferences for a future connection. No permissions are granted yet; access begins only after an agent connects.",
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
    footerState: "No backend connected",
    footerStateConnected: "Support service connected",
    statusConnected: "Connected",
    statusReadyDetail: "You can send a help request.",
    topicsBadgeConnected: "Step 1",
    topicsDescConnected:
      "Choose a help topic, then send a support request below. The status changes when an agent reviews it.",
    ticketStateLabels: {
      waiting: "Waiting for an agent",
      assigned: "Agent assigned",
      active: "Support in progress",
      cancelled: "Cancelled",
      closed: "Closed",
      expired: "Expired",
    },
    ticketStateDetails: {
      waiting: "The status changes once an agent reviews your request.",
      assigned: "An agent has been assigned. Only the permissions you consented to are shared when the session starts.",
      active: "An agent is connected. Only the permissions you consented to apply to this request.",
      cancelled: "Your support request was cancelled.",
      closed: "Your support request has ended.",
      expired: "Your support request has expired.",
    },
    ticketTitle: "Support request status",
    ticketIdle: "No support request in progress yet.",
    ticketRemaining: (remaining) => `Request expires in ${remaining}`,
    ticketExpiredNow: "This support request has expired.",
    ticketTerminalHint: "Send a new help request to create a new ticket.",
    requestReadyBadge: "Available",
    requestReadyDesc:
      "Sending a help request lets an agent review it. Only the permissions you explicitly select are consented to for this request; nothing is granted automatically.",
    requestButtonReady: (fruitName) => `${fruitName} · Send help request`,
    requestButtonNew: (fruitName) => `${fruitName} · Send new help request`,
    requestButtonPending: "Support request in progress",
    requestSending: "Sending request…",
    cancelTicket: "Cancel request",
    cancellingTicket: "Cancelling…",
    permissionsBadgeGranted: "Consented",
    permissionsConnectedDesc:
      "Permissions must be explicitly consented per ticket and are never granted automatically. Starting a session requires screen-view consent.",
    permissionsConnectedNote:
      "Changing permissions applies to a new request. A handoff to another agent resets consent.",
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
  const [ticketBusy, setTicketBusy] = useState<"create" | "cancel" | null>(null);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const embedded = onSupport != null;

  const copy = COPY[lang];
  const topic = copy.fruits[selectedFruit];
  const permissions = consent.permissions;
  const activeRequest: CustomerConsentRequest | null = consent.request;
  const selectedPermissionLabels = PERMISSION_KEYS.filter((key) => permissions[key]).map(
    (key) => copy.permissions[key].shortLabel,
  );
  const attachedPermissionLabels =
    activeRequest?.permissions.map((key) => copy.permissions[key].shortLabel) ?? [];

  // ── Support ticket service (enabled only when /api/support/capabilities says so) ──
  const ticketTerminal = supportTicket != null && isTerminalTicket(supportTicket.state);
  const ticketLive = supportTicket != null && !ticketTerminal;
  const ticketExpired = supportTicket != null && nowMs >= supportTicket.expiresAt;
  const grantedTicketLabels = supportTicket
    ? PERMISSION_KEYS.filter((key) => supportTicket.permissions[key]).map(
        (key) => copy.permissions[key].shortLabel,
      )
    : [];
  const canCreateTicket = supportEnabled && !ticketLive && ticketBusy === null;
  const statusView = supportEnabled
    ? supportTicket
      ? {
          label: copy.ticketStateLabels[supportTicket.state],
          detail: copy.ticketStateDetails[supportTicket.state],
          state: supportTicket.state as string,
        }
      : { label: copy.statusConnected, detail: copy.statusReadyDetail, state: "ready" }
    : { label: copy.statusLabel, detail: copy.statusDetail, state: "disconnected" };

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
    const clearOnLeave = () => {
      setConsent((current) => invalidateCustomerConsent(current));
      setRequestDetailsOpen(false);
      setRequestNotice(null);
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
  }, []);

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

  // Same-tab handoff / retry: read the current ticket for the retained key.
  // Never creates a ticket here; creation only happens on explicit request.
  useEffect(() => {
    if (!supportEnabled) return;
    const key = readSupportKey();
    if (!key) return;
    let alive = true;
    sendSupportTicket({ action: "status", key })
      .then((current) => {
        if (!alive) return;
        setSupportTicket(current);
        if (isTerminalTicket(current.state)) clearSupportKey();
      })
      .catch((error: unknown) => {
        if (!alive) return;
        const status = errorStatus(error);
        if (status === 404 || status === 400) clearSupportKey();
      });
    return () => {
      alive = false;
    };
  }, [supportEnabled]);

  // Status polling while a ticket is live (waiting, assigned or active).
  const pollTicketId = ticketLive ? supportTicket?.id : null;
  const pollTicketState = ticketLive ? supportTicket?.state : null;
  useEffect(() => {
    if (!supportEnabled || !pollTicketId) return;
    let alive = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      const key = readSupportKey();
      if (!key) return;
      inFlight = true;
      try {
        const next = await sendSupportTicket({ action: "status", key });
        if (!alive) return;
        setSupportTicket((previous) =>
          previous &&
          previous.id === next.id &&
          previous.version === next.version &&
          previous.state === next.state &&
          previous.code === next.code &&
          previous.codeExpiresAt === next.codeExpiresAt &&
          previous.permissions.allowViewScreen === next.permissions.allowViewScreen &&
          previous.permissions.allowMouseKeyboard === next.permissions.allowMouseKeyboard &&
          previous.permissions.allowFileClipboard === next.permissions.allowFileClipboard &&
          previous.permissions.enablePrivacyScreen === next.permissions.enablePrivacyScreen
            ? previous
            : next,
        );
        if (isTerminalTicket(next.state)) clearSupportKey();
      } catch (error: unknown) {
        if (!alive) return;
        const status = errorStatus(error);
        if (status === 404 || status === 400) {
          clearSupportKey();
          setSupportTicket(null);
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [supportEnabled, pollTicketId, pollTicketState]);

  // Countdown ticker for code/ticket expiry display only.
  useEffect(() => {
    if (!supportEnabled || !supportTicket || ticketTerminal) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [supportEnabled, supportTicket, ticketTerminal]);

  const selectFruit = (fruitId: FruitId) => {
    if (fruitId === selectedFruit) return;
    setSelectedFruit(fruitId);
    setConsent((current) => changeCustomerTopic(current, selectedFruit, fruitId));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
  };

  const togglePermission = (key: PermissionKey) => {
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
      return base.request ? base : beginCustomerRequest(base, selectedFruit, now);
    });
    setRequestDetailsOpen(true);
  };

  const handleCancelRequest = () => {
    setConsent((current) => cancelCustomerRequest(current));
    setRequestDetailsOpen(false);
    setRequestNotice("cancelled");
  };

  const handleResetPermissions = () => {
    setConsent((current) => invalidateCustomerConsent(current));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
  };

  const handleSupportSubmit = async () => {
    if (!supportEnabled || ticketBusy !== null || ticketLive) return;
    setTicketError(null);
    setTicketBusy("create");
    try {
      const key = ensureSupportKey();
      let created: SupportTicket;
      try {
        created = await sendSupportTicket({
          action: "create",
          key,
          topic: selectedFruit,
          name: "",
          note: "",
          agentCode: "",
        });
      } catch (error: unknown) {
        setTicketError(supportErrorMessage(error));
        return;
      }
      setSupportTicket(created);
      if (isTerminalTicket(created.state)) {
        clearSupportKey();
        return;
      }
      // Issue only with the customer's explicit permission selection.
      try {
        const issued = await sendSupportTicket({
          action: "issue",
          key,
          permissions: toSupportPermissions(consent.permissions),
        });
        setSupportTicket(issued);
        if (isTerminalTicket(issued.state)) clearSupportKey();
      } catch (error: unknown) {
        setTicketError(supportErrorMessage(error));
      }
    } catch {
      setTicketError(copy.supportErrGeneric);
    } finally {
      setTicketBusy(null);
    }
  };

  const handleCancelTicket = async () => {
    if (!supportEnabled || !ticketLive || ticketBusy !== null) return;
    setTicketError(null);
    setTicketBusy("cancel");
    try {
      const key = readSupportKey();
      if (!key) {
        clearSupportKey();
        setSupportTicket(null);
        return;
      }
      const cancelled = await sendSupportTicket({ action: "cancel", key });
      setSupportTicket(cancelled);
      clearSupportKey();
    } catch (error: unknown) {
      setTicketError(supportErrorMessage(error));
      const status = errorStatus(error);
      if (status === 404 || status === 400) {
        clearSupportKey();
        setSupportTicket(null);
      }
    } finally {
      setTicketBusy(null);
    }
  };

  const handlePortalLink = (event: MouseEvent<HTMLAnchorElement>) => {
    setConsent((current) => invalidateCustomerConsent(current));
    setRequestDetailsOpen(false);
    setRequestNotice(null);
    if (!onSupport) return;
    event.preventDefault();
    onSupport(selectedFruit, lang);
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
            href={portalLink("support", selectedFruit, lang)}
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
                const isSelected = selectedFruit === fruitId;
                return (
                  <button
                    key={fruitId}
                    type="button"
                    className="cc-fruit"
                    data-fruit={fruitId}
                    data-testid={`client-fruit-${fruitId}`}
                    aria-pressed={isSelected}
                    aria-label={copy.fruitAria(fruit.name, fruit.headline)}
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
                      ? supportTicket
                        ? copy.ticketStateLabels[supportTicket.state]
                        : copy.requestReadyBadge
                      : copy.requestUnavailable}
                  </span>
                </div>
                <div className="cc-request-topic" aria-live="polite">
                  <span className="cc-inline-fruit" aria-hidden="true">
                    <FruitIllustration fruit={selectedFruit} className="cc-fruit-svg" />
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
                  aria-expanded={supportEnabled ? supportTicket != null : requestAlertVisible}
                  aria-controls={supportEnabled ? "cc-ticket-details" : "cc-request-details"}
                  disabled={supportEnabled ? !canCreateTicket : false}
                  onClick={
                    supportEnabled ? () => void handleSupportSubmit() : handleRequestClick
                  }
                >
                  <span>
                    {supportEnabled
                      ? ticketLive
                        ? copy.requestButtonPending
                        : ticketBusy === "create"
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
                {supportEnabled && (ticketError || supportTicket) && (
                  <div
                    className="cc-ticket"
                    id="cc-ticket-details"
                    data-testid="customer-support-ticket"
                    data-state={supportTicket?.state ?? "none"}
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
                        {ticketLive && (
                          <button
                            type="button"
                            className="cc-ticket-cancel"
                            data-testid="customer-ticket-cancel"
                            disabled={ticketBusy !== null}
                            onClick={() => void handleCancelTicket()}
                          >
                            {ticketBusy === "cancel" ? copy.cancellingTicket : copy.cancelTicket}
                          </button>
                        )}
                      </>
                    ) : null}
                  </div>
                )}
              </section>

            </div>

            <section
              className="cc-pane cc-pane-right cc-permissions"
              aria-labelledby="cc-permissions-title"
              data-testid="customer-permissions"
              data-granted={
                supportEnabled && grantedTicketLabels.length > 0 ? "true" : "false"
              }
            >
              <div className="cc-panel-head cc-permissions-head">
                <h2 className="cc-panel-title" id="cc-permissions-title">
                  <ShieldIcon />
                  <span>{copy.permissionsTitle}</span>
                </h2>
                <span
                  className={
                    supportEnabled && grantedTicketLabels.length > 0
                      ? "cc-badge cc-badge--blue"
                      : "cc-badge"
                  }
                >
                  {supportEnabled && grantedTicketLabels.length > 0
                    ? copy.permissionsBadgeGranted
                    : copy.permissionsBadge}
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
