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
} from "./customerConsent.ts";

const BRAND_NAME = brandDisplayName(FALLBACK_PRODUCT_NAME);

type Lang = "ko" | "en";
type FruitId = "apple" | "banana" | "peach" | "grape" | "pineapple";
type PermissionKey = CustomerPermissionKey;
type RequestNotice = "expired" | "cancelled" | "changed" | null;

const FRUIT_IDS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PERMISSION_KEYS = CUSTOMER_PERMISSION_KEYS;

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
  title: string;
  webChip: string;
  statusLabel: string;
  statusDetail: string;
  topicsTitle: string;
  topicsDesc: string;
  topicsBadge: string;
  fruitAria: (name: string, headline: string) => string;
  fruits: Record<FruitId, FruitCopy>;
  codeLabel: string;
  codePlaceholder: string;
  codeUnissued: string;
  codeAria: string;
  codeHint: string;
  copyLabel: string;
  copyAria: string;
  refreshAria: string;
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
}

const COPY: Record<Lang, Copy> = {
  ko: {
    docTitle: `${BRAND_NAME} 고객 클라이언트`,
    skipToContent: "본문으로 건너뛰기",
    brandSuffix: "고객",
    backToSupport: "고객지원으로 돌아가기",
    footerSupport: "고객지원 포털",
    languageLabel: "표시 언어",
    title: `${BRAND_NAME} 고객용 원격지원 클라이언트`,
    webChip: "웹 클라이언트",
    statusLabel: "연결되지 않음",
    statusDetail: "신뢰할 수 있는 백엔드가 아직 연결되지 않았습니다.",
    topicsTitle: "어떤 도움이 필요하신가요?",
    topicsDesc:
      "도움 유형을 선택하세요. 선택 내용은 이 화면에만 유지되며 아직 서버로 전송되지 않습니다.",
    topicsBadge: "로컬 선택",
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
    codeLabel: "상담원에게 알려줄 지원 번호",
    codePlaceholder: "— — —",
    codeUnissued: "발급 전",
    codeAria: "지원 번호가 아직 발급되지 않았습니다",
    codeHint: "신뢰할 수 있는 백엔드가 연결되면 6자리 번호가 발급됩니다.",
    copyLabel: "복사",
    copyAria: "지원 번호 복사 — 백엔드 연결 후 사용 가능",
    refreshAria: "지원 번호 새로 발급 — 백엔드 연결 후 사용 가능",
    requestTitle: "지원 요청",
    requestUnavailable: "요청 불가",
    requestDesc:
      "신뢰할 수 있는 백엔드가 연결되면 요청을 보낼 수 있습니다. 지금은 접수와 번호 발급이 모두 비활성화되어 있습니다.",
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
      "연결 전까지 선택 내용은 이 화면에만 머뭅니다. 비밀번호나 인증 코드는 요청하지 않습니다.",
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
    footerProduct: `${BRAND_NAME} 고객 클라이언트 · 웹`,
    footerState: "백엔드 연결 없음",
  },
  en: {
    docTitle: `${BRAND_NAME} Customer Client`,
    skipToContent: "Skip to main content",
    brandSuffix: "Customer",
    backToSupport: "Back to support",
    footerSupport: "Support portal",
    languageLabel: "Display language",
    title: `${BRAND_NAME} customer remote-support client`,
    webChip: "Web client",
    statusLabel: "Disconnected",
    statusDetail: "No trusted backend is connected yet.",
    topicsTitle: "What do you need help with?",
    topicsDesc:
      "Choose a support topic. Your choice stays on this screen and is not sent to a server yet.",
    topicsBadge: "Local choice",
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
    codeLabel: "Support code to share with your agent",
    codePlaceholder: "— — —",
    codeUnissued: "Not issued",
    codeAria: "Support code has not been issued yet",
    codeHint: "A 6-digit code will be issued once a trusted backend is connected.",
    copyLabel: "Copy",
    copyAria: "Copy support code — available after a backend connects",
    refreshAria: "Issue a new support code — available after a backend connects",
    requestTitle: "Support request",
    requestUnavailable: "Requests unavailable",
    requestDesc:
      "Requests can be sent once a trusted backend is connected. Triage and code issuance are both inactive for now.",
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
      "Until connected, your choices stay on this screen only. We never ask for passwords or verification codes.",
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
    footerProduct: `${BRAND_NAME} Customer Client · Web`,
    footerState: "No backend connected",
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
      src={brandIconSrc("../icon.svg")}
      alt=""
      width={24}
      height={24}
    />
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

function CopyIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="8.5" y="8.5" width="10.5" height="11" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M15.5 8.5V6.8a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v7.4a2 2 0 0 0 2 2h1.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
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

function KeypadIcon() {
  return (
    <svg className="cc-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M8 9.2h.01M12 9.2h.01M16 9.2h.01M8 12.4h.01M12 12.4h.01M16 12.4h.01M8 15.6h.01M10.8 15.6H16"
        stroke="currentColor"
        strokeWidth="2.1"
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
  const [selectedFruit, setSelectedFruit] = useState<FruitId>(
    () => portalHandoff?.topic ?? "apple",
  );
  const [consent, setConsent] = useState<CustomerConsentState>(createCustomerConsentState);
  const [requestDetailsOpen, setRequestDetailsOpen] = useState(false);
  const [requestNotice, setRequestNotice] = useState<RequestNotice>(null);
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
      data-connection="disconnected"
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
          <div className="cc-lang" role="group" aria-label={copy.languageLabel}>
            <button
              type="button"
              lang="ko"
              aria-pressed={lang === "ko"}
              onClick={() => setLang("ko")}
            >
              한국어
            </button>
            <button
              type="button"
              lang="en"
              aria-pressed={lang === "en"}
              onClick={() => setLang("en")}
            >
              English
            </button>
          </div>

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
                  data-state="disconnected"
                >
                  <span className="cc-status-dot" aria-hidden="true" />
                  <span className="cc-status-label">{copy.statusLabel}</span>
                  <span className="cc-status-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="cc-status-detail">{copy.statusDetail}</span>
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
                <p className="cc-section-desc">{copy.topicsDesc}</p>
              </div>
              <span className="cc-badge cc-badge--blue">{copy.topicsBadge}</span>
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
              <section className="cc-code-panel" aria-labelledby="cc-code-label">
                <div className="cc-code-label" id="cc-code-label">
                  <KeypadIcon />
                  <span>{copy.codeLabel}</span>
                </div>
                <div className="cc-code-row">
                  <div
                    className="cc-code-value"
                    data-testid="customer-client-code"
                    data-state="unavailable"
                    aria-label={copy.codeAria}
                  >
                    <span className="cc-code-placeholder" aria-hidden="true">
                      {copy.codePlaceholder}
                    </span>
                    <span className="cc-code-unissued">{copy.codeUnissued}</span>
                  </div>
                  <div className="cc-code-actions">
                    <button
                      type="button"
                      className="cc-icon-btn"
                      data-testid="customer-client-copy-code"
                      disabled
                      aria-label={copy.copyAria}
                      title={copy.copyAria}
                    >
                      <CopyIcon />
                      <span>{copy.copyLabel}</span>
                    </button>
                    <button
                      type="button"
                      className="cc-icon-btn cc-icon-btn--square"
                      data-testid="customer-client-refresh-code"
                      disabled
                      aria-label={copy.refreshAria}
                      title={copy.refreshAria}
                    >
                      <RefreshIcon />
                    </button>
                  </div>
                </div>
                <p className="cc-code-hint">{copy.codeHint}</p>
              </section>

              <section className="cc-request" aria-labelledby="cc-request-title">
                <div className="cc-panel-head">
                  <h2 className="cc-panel-title" id="cc-request-title">
                    <UnplugIcon />
                    <span>{copy.requestTitle}</span>
                  </h2>
                  <span className="cc-badge cc-badge--yellow">{copy.requestUnavailable}</span>
                </div>
                <p className="cc-request-desc" id="cc-request-desc">
                  {copy.requestDesc}
                </p>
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
                  data-available="false"
                  aria-expanded={requestAlertVisible}
                  aria-controls="cc-request-details"
                  aria-describedby="cc-request-desc"
                  onClick={handleRequestClick}
                >
                  <span>{copy.requestButton(topic.name)}</span>
                  <ArrowRightIcon />
                </button>
                {requestAlertVisible && (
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
              </section>

              <p className="cc-privacy-note">
                <ShieldIcon />
                <span>{copy.privacyNote}</span>
              </p>
            </div>

            <section
              className="cc-pane cc-pane-right cc-permissions"
              aria-labelledby="cc-permissions-title"
              data-testid="customer-permissions"
              data-granted="false"
            >
              <div className="cc-panel-head cc-permissions-head">
                <h2 className="cc-panel-title" id="cc-permissions-title">
                  <ShieldIcon />
                  <span>{copy.permissionsTitle}</span>
                </h2>
                <span className="cc-badge">{copy.permissionsBadge}</span>
              </div>
              <p className="cc-permissions-desc">{copy.permissionsDesc}</p>

              <p className="cc-granted">
                <span className="cc-granted-dot" aria-hidden="true" />
                <span>{copy.noPermissionsGranted}</span>
              </p>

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
                        <span className="cc-perm-desc">{item.description}</span>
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

              <p className="cc-perm-summary" aria-live="polite">
                {copy.willRequestPrefix}:{" "}
                <strong>
                  {selectedPermissionLabels.length > 0
                    ? selectedPermissionLabels.join(" · ")
                    : copy.noneSelected}
                </strong>
              </p>
              <p className="cc-perm-note">{copy.permissionsNote}</p>
            </section>
          </div>

          <footer className="cc-window-footer">
            <div className="cc-footer-meta">
              <span>{copy.footerProduct}</span>
              <span className="cc-footer-dot" aria-hidden="true" />
              <span>{copy.footerState}</span>
            </div>
            <a
              className="cc-footer-link"
              href={portalLink("support", selectedFruit, lang)}
              onClick={handlePortalLink}
            >
              <span>{copy.footerSupport}</span>
              <ArrowRightIcon />
            </a>
          </footer>
        </section>
      </main>
    </div>
  );
}
