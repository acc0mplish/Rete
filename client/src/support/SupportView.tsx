import { useEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import { flushSync } from "react-dom";
import { portalLink } from "../lib/portalHandoff";
import { brandDisplayName, brandIconSrc } from "../lib/branding";
import { FALLBACK_PRODUCT_NAME } from "../lib/app-info";
import { FruitIllustration } from "../customer/FruitIllustrations";
import {
  RELEASE_ARCHES,
  RELEASE_CHANNELS,
  selectCustomerRelease,
  type ReleaseArch,
  type ReleaseCatalog,
  type ReleaseChannel,
  type ReleaseUnavailableReason,
} from "./releaseMetadata";

type Lang = "ko" | "en";
type Theme = "dark" | "light";
type FruitId = "apple" | "banana" | "peach" | "grape" | "pineapple";
type PlatformId = "windows" | "macos" | "linux";
type FieldKey = "name" | "agentCode" | "note";
type ErrorCode = "nameTooLong" | "agentCodeInvalid" | "noteTooLong";
type SubmitStatus = "idle" | "unavailable";

const LANG_KEY = "rete.support.lang";
const FRUITS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PLATFORMS: readonly PlatformId[] = ["windows", "macos", "linux"];
const LANG_OPTIONS: readonly Lang[] = ["ko", "en"];
const THEME_OPTIONS: readonly Theme[] = ["dark", "light"];
const FIELD_ORDER: readonly FieldKey[] = ["name", "agentCode", "note"];
const BRAND_NAME = brandDisplayName(FALLBACK_PRODUCT_NAME);
const MAX_NAME = 40;
const MAX_NOTE = 500;
const AGENT_CODE_PATTERN = /^\d{6}$/;

interface TopicCopy {
  name: string;
  headline: string;
  description: string;
}

interface PlatformCopy {
  name: string;
  requirement: string;
  detail: string;
}

interface PortalCopy {
  htmlTitle: string;
  brandSuffix: string;
  brandHomeLabel: string;
  headerNavLabel: string;
  customerClient: string;
  languageLabel: string;
  langNames: Record<Lang, string>;
  themeLabel: string;
  themeNames: Record<Theme, string>;
  hero: {
    eyebrow: string;
    title: string;
    lead: string;
  };
  topics: {
    step: string;
    heading: string;
    hint: string;
    groupLabel: string;
    selectedTag: string;
    items: Record<FruitId, TopicCopy>;
  };
  request: {
    summaryKicker: string;
    formLabel: string;
    title: string;
    intro: string;
    nameLabel: string;
    namePlaceholder: string;
    agentCodeLabel: string;
    agentCodePlaceholder: string;
    noteLabel: string;
    notePlaceholder: string;
    submit: string;
    clearInputs: string;
    inputsCleared: string;
    discardConfirm: string;
    backendNote: string;
    unavailableTitle: string;
    unavailableBody: string;
    errors: Record<ErrorCode, string>;
  };
  download: {
    kicker: string;
    heading: string;
    description: string;
    openClient: string;
    noteTitle: string;
    noteBody: string;
    recommended: string;
    buttonPending: string;
    buttonAvailable: string;
    archLabel: string;
    channelLabel: string;
    archNames: Record<ReleaseArch, string>;
    channelNames: Record<ReleaseChannel, string>;
    versionLabel: string;
    signatureLabel: string;
    shaLabel: string;
    detailsLabel: string;
    fileNameLabel: string;
    algorithmLabel: string;
    keyIdLabel: string;
    noteAvailableTitle: string;
    noteAvailableBody: string;
    reasons: Record<ReleaseUnavailableReason, string>;
    platforms: Record<PlatformId, PlatformCopy>;
  };
  footer: {
    rights: string;
    privacy: string;
    clientLink: string;
  };
}

const COPY: Record<Lang, PortalCopy> = {
  ko: {
    htmlTitle: `${BRAND_NAME} 고객지원`,
    brandSuffix: "고객지원",
    brandHomeLabel: `${BRAND_NAME} 고객지원 홈`,
    headerNavLabel: "바로가기",
    customerClient: "고객 클라이언트",
    languageLabel: "언어 선택",
    langNames: { ko: "한국어", en: "English" },
    themeLabel: "화면 테마",
    themeNames: { dark: "다크", light: "라이트" },
    hero: {
      eyebrow: `${BRAND_NAME} 고객지원 미리보기 · 접수 서버 연결 전`,
      title: "어떤 도움이 필요하신가요?",
      lead: "다섯 가지 과일 중 지금 상황과 가장 가까운 항목을 고르세요. 현재는 미리보기 화면이며, 접수 서버가 아직 연결되지 않아 입력한 내용이 전송되거나 저장되지 않습니다.",
    },
    topics: {
      step: "01",
      heading: "상황에 맞는 과일을 골라주세요",
      hint: "하나를 선택하면 아래 안내가 바뀝니다.",
      groupLabel: "고객지원 주제 선택",
      selectedTag: "선택됨",
      items: {
        apple: {
          name: "사과",
          headline: "화면이 멈추거나 PC가 느려요",
          description:
            "프로그램 응답 없음, 업데이트 오류, 저장 공간 부족처럼 화면이 멈추거나 느려질 때 선택하세요.",
        },
        banana: {
          name: "바나나",
          headline: "네트워크·프린터 연결이 끊겨요",
          description:
            "Wi‑Fi, VPN, 프린터, 외부 모니터가 연결되지 않거나 자주 끊길 때 선택하세요.",
        },
        peach: {
          name: "복숭아",
          headline: "프로그램 설치·설정이 어려워요",
          description:
            "필수 앱 설치, 계정 설정, 화면·소리 환경 구성이 어려울 때 선택하세요.",
        },
        grape: {
          name: "포도",
          headline: "로그인·보안·인증이 안 돼요",
          description:
            "비밀번호, 2단계 인증(OTP), 앱 잠금 해제, 권한 승인에서 막혔을 때 선택하세요.",
        },
        pineapple: {
          name: "파인애플",
          headline: "바로 화면을 보여주며 물어볼래요",
          description:
            "설명이 길어지기 전에 상담원에게 내 화면을 바로 보여주고 싶을 때 선택하세요.",
        },
      },
    },
    request: {
      summaryKicker: "02 · 선택한 주제",
      formLabel: "고객지원 요청 양식",
      title: "요청 내용을 적어주세요",
      intro: "모든 항목은 선택 사항입니다. 편한 내용만 간단히 적어주세요.",
      nameLabel: "성함 또는 부서",
      namePlaceholder: "예: 김레테 / 운영팀 (선택)",
      agentCodeLabel: "상담원 지원 코드 (6자리, 선택)",
      agentCodePlaceholder: "6자리 숫자 (예: 482917)",
      noteLabel: "어떤 도움이 필요한가요?",
      notePlaceholder: "겪고 있는 증상과 화면에 보이는 내용을 적어주세요. (선택, 500자 이하)",
      submit: "지원 요청 보내기",
      clearInputs: "입력 지우기",
      inputsCleared: "입력한 내용을 모두 지웠습니다.",
      discardConfirm: "작성 중인 입력 내용이 있습니다. 저장되지 않은 내용을 버리고 이동할까요?",
      backendNote:
        "접수 서버(고객 요청 생성 API)가 연결되지 않아 제출해도 실제로 전송·저장되지 않습니다. 입력한 내용은 이 탭의 메모리에만 남아 다시 시도할 수 있습니다.",
      unavailableTitle: "접수 서버가 아직 연결되지 않았습니다",
      unavailableBody:
        "입력한 내용은 검증을 통과했지만 전송·접수되지는 않았습니다. 접수 번호가 발급되지 않았으며, 입력 내용은 이 탭의 메모리에만 남아 다시 시도할 수 있고 화면을 떠나면 사라집니다.",
      errors: {
        nameTooLong: "성함 또는 부서는 40자 이하로 입력해 주세요.",
        agentCodeInvalid: "상담원 지원 코드는 숫자 6자리로 입력해 주세요. (예: 482917)",
        noteTooLong: "내용은 500자 이하로 적어주세요.",
      },
    },
    download: {
      kicker: "고객용 앱",
      heading: `${BRAND_NAME} 고객용 클라이언트`,
      description:
        "상담원과 화면을 공유할 때 쓰는 데스크톱 클라이언트입니다. 게시된 고객용 패키지가 있는 경우에만 해당 운영체제·아키텍처·채널의 설치 파일을 내려받을 수 있습니다.",
      openClient: "고객 클라이언트 열기",
      noteTitle: "다운로드는 준비 중입니다",
      noteBody:
        "고객용 배포 정보가 아직 게시되지 않았습니다. 설치 파일과 서명 정보가 게시되면 해당 조합의 버튼이 활성화됩니다.",
      recommended: "이 기기용",
      buttonPending: "다운로드 준비 중",
      buttonAvailable: "설치 파일 내려받기",
      archLabel: "아키텍처",
      channelLabel: "배포 채널",
      archNames: { x64: "64비트 (x64)", arm64: "ARM64" },
      channelNames: { stable: "안정 (stable)", beta: "베타 (beta)" },
      versionLabel: "버전",
      signatureLabel: "서명 값",
      shaLabel: "SHA-256",
      detailsLabel: "패키지 세부 정보 (파일명 · SHA-256 · 서명)",
      fileNameLabel: "파일명",
      algorithmLabel: "서명 알고리즘",
      keyIdLabel: "키 ID",
      noteAvailableTitle: "게시된 고객용 패키지만 표시합니다",
      noteAvailableBody:
        "운영체제·아키텍처·채널·버전·서명이 모두 일치하는 고객용 설치본만 연결되며, 없는 조합은 다른 역할의 설치본으로 대체하지 않습니다. 여기에는 게시자가 제공한 서명 정보가 표시되며, 패키지 검증은 별도로 수행됩니다.",
      reasons: {
        "no-metadata": "고객용 배포 정보가 게시되지 않았습니다.",
        "unsupported-environment": "지원하지 않는 운영체제·아키텍처 조합입니다.",
        "invalid-version": "요청한 버전 형식이 올바르지 않습니다.",
        "no-package": "이 조합의 고객용 설치 파일이 없습니다.",
        "version-not-found": "요청한 버전의 고객용 설치 파일이 없습니다.",
        "not-customer": "다른 역할의 설치본만 있어 대체하지 않았습니다.",
        "ambiguous-package": "조건이 같은 설치 파일이 여러 개여서 선택할 수 없습니다.",
      },
      platforms: {
        windows: {
          name: "Windows",
          requirement: "Windows 10 / 11 (64비트)",
          detail: "설치 없이 바로 실행하는 데스크톱 클라이언트",
        },
        macos: {
          name: "macOS",
          requirement: "macOS 12 Monterey 이상",
          detail: "Apple Silicon과 Intel을 모두 지원",
        },
        linux: {
          name: "Linux",
          requirement: "Ubuntu 20.04 이상 · X11 / Wayland",
          detail: "AppImage 형식으로 제공 예정",
        },
      },
    },
    footer: {
      rights: `${BRAND_NAME} 고객지원 포털`,
      privacy: "미리보기 화면에서는 입력한 내용이 전송·저장되지 않습니다.",
      clientLink: "고객 클라이언트",
    },
  },
  en: {
    htmlTitle: `${BRAND_NAME} Support`,
    brandSuffix: "Support",
    brandHomeLabel: `${BRAND_NAME} support home`,
    headerNavLabel: "Quick links",
    customerClient: "Customer client",
    languageLabel: "Choose language",
    langNames: { ko: "한국어", en: "English" },
    themeLabel: "Color theme",
    themeNames: { dark: "Dark", light: "Light" },
    hero: {
      eyebrow: `${BRAND_NAME} Support preview · intake server not connected yet`,
      title: "What can we help you with?",
      lead: "Pick the fruit that best matches your situation. This is a preview: the intake server isn't connected yet, so anything you enter isn't sent or saved.",
    },
    topics: {
      step: "01",
      heading: "Choose the fruit that fits your issue",
      hint: "Select one to update the guidance below.",
      groupLabel: "Choose a support topic",
      selectedTag: "Selected",
      items: {
        apple: {
          name: "Apple",
          headline: "My screen is frozen or my PC is slow",
          description:
            "Choose this when apps stop responding, updates fail, storage runs low, or everything feels sluggish.",
        },
        banana: {
          name: "Banana",
          headline: "Network or printer keeps dropping",
          description:
            "Choose this when Wi‑Fi, VPN, a printer, or an external display won't connect or keeps disconnecting.",
        },
        peach: {
          name: "Peach",
          headline: "Installing or setting something up is hard",
          description:
            "Choose this when you need help installing an app or setting up your display, audio, or account.",
        },
        grape: {
          name: "Grape",
          headline: "Sign-in, security, or verification fails",
          description:
            "Choose this when you're stuck on a password, two-step code (OTP), app lock, or permission prompt.",
        },
        pineapple: {
          name: "Pineapple",
          headline: "I'd rather show my screen and ask",
          description:
            "Choose this when you want to show your screen to an agent right away instead of explaining it.",
        },
      },
    },
    request: {
      summaryKicker: "02 · Selected topic",
      formLabel: "Support request form",
      title: "Tell us what's going on",
      intro: "All fields are optional. Add only the details you're comfortable sharing.",
      nameLabel: "Name or team",
      namePlaceholder: "e.g. Alex Kim / Operations (optional)",
      agentCodeLabel: "Agent support code (6 digits, optional)",
      agentCodePlaceholder: "6-digit number (e.g. 482917)",
      noteLabel: "What do you need help with?",
      notePlaceholder: "Describe the symptoms and what you see on screen. (optional, up to 500 characters)",
      submit: "Send support request",
      clearInputs: "Clear inputs",
      inputsCleared: "All inputs cleared.",
      discardConfirm: "You have unsaved input. Discard it and leave this page?",
      backendNote:
        "The intake server (customer request creation API) isn't connected yet, so submitting won't send or store anything. Your details stay only in this tab's memory for a retry.",
      unavailableTitle: "The intake server isn't connected yet",
      unavailableBody:
        "Your details passed validation, but nothing was sent or filed. No ticket number was issued; your text stays only in this tab's memory for a retry and disappears when you leave this page.",
      errors: {
        nameTooLong: "Keep your name or team at 40 characters or fewer.",
        agentCodeInvalid: "Enter the agent support code as 6 digits (e.g. 482917).",
        noteTooLong: "Keep your message at 500 characters or fewer.",
      },
    },
    download: {
      kicker: "Customer app",
      heading: `${BRAND_NAME} customer client`,
      description:
        "The desktop client used to share your screen with an agent. An installer can be downloaded only when published customer packages are listed for that OS, architecture, and channel.",
      openClient: "Open customer client",
      noteTitle: "Downloads are being prepared",
      noteBody:
        "Customer release metadata hasn't been published yet. Once installer files and signature details are published, buttons for matching combinations become available.",
      recommended: "For this device",
      buttonPending: "Download coming soon",
      buttonAvailable: "Download installer",
      archLabel: "Architecture",
      channelLabel: "Release channel",
      archNames: { x64: "64-bit (x64)", arm64: "ARM64" },
      channelNames: { stable: "Stable", beta: "Beta" },
      versionLabel: "Version",
      signatureLabel: "Signature value",
      shaLabel: "SHA-256",
      detailsLabel: "Package details (file name · SHA-256 · signature)",
      fileNameLabel: "File name",
      algorithmLabel: "Signature algorithm",
      keyIdLabel: "Key ID",
      noteAvailableTitle: "Only published customer packages are shown",
      noteAvailableBody:
        "Only customer installers matching OS, architecture, channel, version, and signature are linked. Missing combinations are not substituted with another role's installer. Publisher signature info is displayed here; package verification happens separately.",
      reasons: {
        "no-metadata": "Customer release metadata hasn't been published.",
        "unsupported-environment": "This OS and architecture combination isn't supported.",
        "invalid-version": "The requested version is not a valid version.",
        "no-package": "No customer installer exists for this combination.",
        "version-not-found": "No customer installer exists for the requested version.",
        "not-customer": "Only another role's installer exists, so it was not substituted.",
        "ambiguous-package": "Multiple installers match the same conditions, so none was selected.",
      },
      platforms: {
        windows: {
          name: "Windows",
          requirement: "Windows 10 / 11 (64-bit)",
          detail: "Portable desktop client — no installation needed",
        },
        macos: {
          name: "macOS",
          requirement: "macOS 12 Monterey or later",
          detail: "Supports both Apple Silicon and Intel",
        },
        linux: {
          name: "Linux",
          requirement: "Ubuntu 20.04+ · X11 / Wayland",
          detail: "Will be offered as an AppImage",
        },
      },
    },
    footer: {
      rights: `${BRAND_NAME} Support Portal`,
      privacy: "In this preview, nothing you enter is sent or stored.",
      clientLink: "Customer client",
    },
  },
};

interface FormValues {
  name: string;
  agentCode: string;
  note: string;
}

type FieldErrors = Partial<Record<FieldKey, ErrorCode>>;

const EMPTY_VALUES: FormValues = { name: "", agentCode: "", note: "" };

function detectInitialLanguage(): Lang {
  try {
    if (typeof window !== "undefined") {
      const stored = window.localStorage.getItem(LANG_KEY);
      if (stored === "ko" || stored === "en") return stored;
    }
  } catch {
    // Storage can be unavailable in hardened or private contexts.
  }
  const preferences =
    typeof navigator !== "undefined"
      ? navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : [navigator.language]
      : [];
  return preferences.some((tag) => typeof tag === "string" && tag.toLowerCase().startsWith("ko"))
    ? "ko"
    : "en";
}

function detectPlatform(): PlatformId {
  if (typeof navigator === "undefined") return "windows";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("mac os") || ua.includes("macintosh") || ua.includes("iphone") || ua.includes("ipad")) {
    return "macos";
  }
  if (ua.includes("linux") && !ua.includes("android")) return "linux";
  return "windows";
}

function detectArchitecture(): ReleaseArch {
  if (typeof navigator === "undefined") return "x64";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("arm64") || ua.includes("aarch64") || ua.includes("armv8")) return "arm64";
  return "x64";
}

function validateRequest(values: FormValues): FieldErrors {
  const errors: FieldErrors = {};
  const name = values.name.trim();
  const agentCode = values.agentCode.trim();
  const note = values.note.trim();
  if (name.length > MAX_NAME) errors.name = "nameTooLong";
  if (agentCode.length > 0 && !AGENT_CODE_PATTERN.test(agentCode)) errors.agentCode = "agentCodeInvalid";
  if (note.length > MAX_NOTE) errors.note = "noteTooLong";
  return errors;
}

interface IconProps {
  className?: string;
}

function IconArrowRight({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="M5 12h13" />
      <path d="M13 6.5 18.5 12 13 17.5" />
    </svg>
  );
}

function IconCheck({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

function IconInfo({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 11v5.2" />
      <path d="M12 7.7h.01" />
    </svg>
  );
}

function IconDownload({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="M12 4v10.5" />
      <path d="m7.8 10.6 4.2 4.2 4.2-4.2" />
      <path d="M5 19.2h14" />
    </svg>
  );
}

function IconSun({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.8v2.2M12 19v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.8 12H5M19 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" />
    </svg>
  );
}

function IconMoon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="M20.2 14.8A8.4 8.4 0 0 1 9.2 3.8a8.4 8.4 0 1 0 11 11Z" />
    </svg>
  );
}

function IconClient({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <rect x="3.5" y="4.8" width="17" height="11.4" rx="2.2" />
      <path d="M9 20h6" />
      <path d="M12 16.2V20" />
    </svg>
  );
}

function PlatformIcon({ platform, className }: IconProps & { platform: PlatformId }) {
  if (platform === "windows") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
        <rect x="4" y="4.5" width="6.8" height="6.8" rx="1.2" />
        <rect x="13.2" y="4.5" width="6.8" height="6.8" rx="1.2" />
        <rect x="4" y="12.7" width="6.8" height="6.8" rx="1.2" />
        <rect x="13.2" y="12.7" width="6.8" height="6.8" rx="1.2" />
      </svg>
    );
  }
  if (platform === "macos") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
        <rect x="4" y="5" width="16" height="11" rx="2" />
        <path d="M2.5 19h19" />
        <path d="M12 16v3" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <rect x="3.5" y="4.8" width="17" height="14.4" rx="2.2" />
      <path d="m7.4 9.4 3 2.6-3 2.6" />
      <path d="M12.6 14.8h4" />
    </svg>
  );
}

interface SupportPortalProps {
  handoff?: { topic: FruitId; lang: Lang } | null;
  onCustomer?: (topic: FruitId, lang: Lang) => void;
  releaseCatalog?: ReleaseCatalog | null;
}

export function SupportPortal({ handoff, onCustomer, releaseCatalog = null }: SupportPortalProps) {
  const embedded = onCustomer !== undefined;
  const [lang, setLang] = useState<Lang>(() => handoff?.lang ?? detectInitialLanguage());
  const [theme, setTheme] = useState<Theme>("dark");
  const [fruit, setFruit] = useState<FruitId>(handoff?.topic ?? "apple");
  const [values, setValues] = useState<FormValues>(EMPTY_VALUES);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [status, setStatus] = useState<SubmitStatus>("idle");
  const [clearedNotice, setClearedNotice] = useState(false);
  const [platform] = useState<PlatformId>(detectPlatform);
  const [arch, setArch] = useState<ReleaseArch>(detectArchitecture);
  const [channel, setChannel] = useState<ReleaseChannel>("stable");
  const nameRef = useRef<HTMLInputElement>(null);
  const agentCodeRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const copy = COPY[lang];
  const topic = copy.topics.items[fruit];
  const noteLength = values.note.length;
  const noteOver = noteLength > MAX_NOTE;
  const isDirty = values.name !== "" || values.agentCode !== "" || values.note !== "";

  useEffect(() => {
    if (embedded) return;
    document.documentElement.lang = lang;
    document.title = COPY[lang].htmlTitle;
    try {
      window.localStorage.setItem(LANG_KEY, lang);
    } catch {
      // Persisting language is a convenience only.
    }
  }, [lang, embedded]);

  useEffect(() => {
    // Private draft text lives only in memory: wipe it before the page can be cached or restored.
    const clearPrivateDraft = () => {
      flushSync(() => {
        setValues(EMPTY_VALUES);
        setErrors({});
        setStatus("idle");
        setClearedNotice(false);
      });
      if (nameRef.current) nameRef.current.value = "";
      if (agentCodeRef.current) agentCodeRef.current.value = "";
      if (noteRef.current) noteRef.current.value = "";
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) clearPrivateDraft();
    };
    window.addEventListener("pagehide", clearPrivateDraft);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pagehide", clearPrivateDraft);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  const updateField = (field: FieldKey, value: string) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (status !== "idle") setStatus("idle");
    if (clearedNotice) setClearedNotice(false);
  };

  const selectFruit = (next: FruitId) => {
    if (next === fruit) return;
    setFruit(next);
    if (status !== "idle") setStatus("idle");
  };

  const clearInputs = () => {
    setValues(EMPTY_VALUES);
    setErrors({});
    setStatus("idle");
    setClearedNotice(true);
  };

  const handlePortalLink = (event: MouseEvent<HTMLAnchorElement>, toCustomer: boolean) => {
    const modified = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (embedded) {
      event.preventDefault();
      if (isDirty && !modified && !window.confirm(copy.request.discardConfirm)) return;
      if (toCustomer) onCustomer?.(fruit, lang);
      return;
    }
    if (!isDirty || modified) return;
    if (!window.confirm(copy.request.discardConfirm)) event.preventDefault();
  };

  const handleBrandNavigation = (event: MouseEvent<HTMLAnchorElement>) => {
    handlePortalLink(event, false);
  };

  const handleCustomerNavigation = (event: MouseEvent<HTMLAnchorElement>) => {
    handlePortalLink(event, true);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setClearedNotice(false);
    const nextErrors = validateRequest(values);
    setErrors(nextErrors);
    const firstInvalid = FIELD_ORDER.find((field) => Boolean(nextErrors[field]));

    if (firstInvalid) {
      setStatus("idle");
      if (firstInvalid === "name") nameRef.current?.focus();
      else if (firstInvalid === "agentCode") agentCodeRef.current?.focus();
      else noteRef.current?.focus();
      return;
    }

    // No intake backend contract exists yet: never fabricate a ticket or a success receipt.
    setStatus("unavailable");
  };

  return (
    <div data-testid="customer-support-portal" className="rete-public" data-theme={theme}>
      <header className="rp-header">
        <div className="rp-header-inner">
          <a className="rp-brand" href="./" aria-label={copy.brandHomeLabel} onClick={handleBrandNavigation}>
            <img
              className="rp-brand-icon"
              src={brandIconSrc("../icon.svg")}
              alt=""
              width={26}
              height={26}
            />
            <span className="rp-brand-name">{BRAND_NAME}</span>
            <span className="rp-brand-suffix">{copy.brandSuffix}</span>
          </a>

          <div className="rp-header-actions">
            <nav aria-label={copy.headerNavLabel}>
              <a
                className="rp-btn rp-btn-ghost rp-handoff"
                href={portalLink("customer", fruit, lang)}
                data-testid="open-customer-client"
                aria-label={copy.customerClient}
                onClick={handleCustomerNavigation}
              >
                <IconClient />
                <span>{copy.customerClient}</span>
                <IconArrowRight />
              </a>
            </nav>

            <div className="rp-lang" role="group" aria-label={copy.languageLabel}>
              {LANG_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  lang={option}
                  data-testid={`lang-${option}`}
                  className="rp-lang-btn"
                  aria-pressed={lang === option}
                  onClick={() => setLang(option)}
                >
                  {copy.langNames[option]}
                </button>
              ))}
            </div>

            <div className="rp-lang rp-theme" role="group" aria-label={copy.themeLabel}>
              {THEME_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  data-testid={`theme-${option}`}
                  className="rp-lang-btn rp-theme-btn"
                  aria-pressed={theme === option}
                  aria-label={`${copy.themeLabel}: ${copy.themeNames[option]}`}
                  title={copy.themeNames[option]}
                  onClick={() => setTheme(option)}
                >
                  {option === "dark" ? <IconMoon /> : <IconSun />}
                  <span className="rp-theme-label">{copy.themeNames[option]}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </header>

      <main className="rp-main">
        <section className="rp-hero" aria-labelledby="rp-hero-title">
          <p className="rp-eyebrow">
            <span className="rp-eyebrow-dot" aria-hidden="true" />
            {copy.hero.eyebrow}
          </p>
          <h1 id="rp-hero-title">{copy.hero.title}</h1>
          <p className="rp-hero-lead">{copy.hero.lead}</p>
        </section>

        <section className="rp-section" aria-labelledby="rp-topics-title">
          <div className="rp-section-head">
            <div className="rp-section-title">
              <span className="rp-step-chip" aria-hidden="true">
                {copy.topics.step}
              </span>
              <h2 id="rp-topics-title">{copy.topics.heading}</h2>
            </div>
            <p className="rp-section-hint">{copy.topics.hint}</p>
          </div>

          <div className="rp-fruit-grid" role="group" aria-label={copy.topics.groupLabel}>
            {FRUITS.map((fruitId) => {
              const item = copy.topics.items[fruitId];
              const isSelected = fruit === fruitId;
              return (
                <button
                  key={fruitId}
                  type="button"
                  data-testid={`fruit-card-${fruitId}`}
                  className="rp-fruit"
                  aria-pressed={isSelected}
                  onClick={() => selectFruit(fruitId)}
                >
                  <span className="rp-fruit-art">
                    <FruitIllustration fruit={fruitId} className="rp-fruit-svg" />
                    {isSelected ? (
                      <span className="rp-fruit-check" aria-hidden="true">
                        <IconCheck />
                      </span>
                    ) : null}
                  </span>
                  <span className="rp-fruit-copy">
                    <span className="rp-fruit-name">
                      {item.name}
                      {isSelected ? <span className="rp-fruit-selected"> · {copy.topics.selectedTag}</span> : null}
                    </span>
                    <span className="rp-fruit-headline">{item.headline}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="rp-panel" aria-labelledby="rp-request-title">
          <div className="rp-notice" role="note" data-testid="offline-submission-warning">
            <IconInfo />
            <div>
              <strong>{copy.request.unavailableTitle}</strong>
              <p>{copy.request.backendNote}</p>
            </div>
          </div>
          <div className="rp-request-grid">
            <div className="rp-summary">
              <span className="rp-art-frame">
                <FruitIllustration fruit={fruit} className="rp-art-svg" />
              </span>
              <p className="rp-kicker">
                {copy.request.summaryKicker} · {topic.name}
              </p>
              <h2 id="rp-request-title">{topic.headline}</h2>
              <p>{topic.description}</p>
            </div>

            <form className="rp-form" noValidate onSubmit={handleSubmit} aria-label={copy.request.formLabel}>
              <div className="rp-form-head">
                <h3>{copy.request.title}</h3>
                <p>{copy.request.intro}</p>
              </div>

              <div className="rp-fields">
                <div className="rp-field">
                  <label className="rp-label" htmlFor="rp-name">
                    {copy.request.nameLabel}
                  </label>
                  <input
                    ref={nameRef}
                    id="rp-name"
                    name="name"
                    type="text"
                    className="rp-input"
                    data-testid="customer-name-input"
                    autoComplete="name"
                    value={values.name}
                    placeholder={copy.request.namePlaceholder}
                    aria-invalid={errors.name ? true : undefined}
                    aria-describedby={errors.name ? "rp-name-error" : undefined}
                    onChange={(event) => updateField("name", event.target.value)}
                  />
                  {errors.name ? (
                    <p id="rp-name-error" className="rp-error" role="alert">
                      {copy.request.errors[errors.name]}
                    </p>
                  ) : null}
                </div>

                <div className="rp-field">
                  <label className="rp-label" htmlFor="rp-agent-code">
                    {copy.request.agentCodeLabel}
                  </label>
                  <input
                    ref={agentCodeRef}
                    id="rp-agent-code"
                    name="agentCode"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    className="rp-input"
                    data-testid="customer-agent-code-input"
                    autoComplete="off"
                    pattern="[0-9]*"
                    value={values.agentCode}
                    placeholder={copy.request.agentCodePlaceholder}
                    aria-invalid={errors.agentCode ? true : undefined}
                    aria-describedby={errors.agentCode ? "rp-agent-code-error" : undefined}
                    onChange={(event) => updateField("agentCode", event.target.value)}
                  />
                  {errors.agentCode ? (
                    <p id="rp-agent-code-error" className="rp-error" role="alert">
                      {copy.request.errors[errors.agentCode]}
                    </p>
                  ) : null}
                </div>

                <div className="rp-field rp-field-wide">
                  <div className="rp-label-row">
                    <label className="rp-label" htmlFor="rp-note">
                      {copy.request.noteLabel}
                    </label>
                    <span
                      id="rp-note-counter"
                      className={noteOver ? "rp-counter is-over" : "rp-counter"}
                      aria-label={`${noteLength} / ${MAX_NOTE}`}
                    >
                      {noteLength} / {MAX_NOTE}
                    </span>
                  </div>
                  <textarea
                    ref={noteRef}
                    id="rp-note"
                    name="note"
                    rows={4}
                    className="rp-input"
                    data-testid="customer-note-input"
                    value={values.note}
                    placeholder={copy.request.notePlaceholder}
                    aria-invalid={errors.note ? true : undefined}
                    aria-describedby={errors.note ? "rp-note-error rp-note-counter" : "rp-note-counter"}
                    onChange={(event) => updateField("note", event.target.value)}
                  />
                  {errors.note ? (
                    <p id="rp-note-error" className="rp-error" role="alert">
                      {copy.request.errors[errors.note]}
                    </p>
                  ) : null}
                </div>
              </div>

              {status === "unavailable" ? (
                <div className="rp-notice" role="alert" data-testid="submission-unavailable">
                  <IconInfo />
                  <div>
                    <strong>{copy.request.unavailableTitle}</strong>
                    <p>{copy.request.unavailableBody}</p>
                  </div>
                </div>
              ) : null}

              <div className="rp-form-actions">
                <div className="rp-form-buttons">
                  <button type="submit" className="rp-btn rp-btn-primary" data-testid="submit-customer-support-btn">
                    <span>{copy.request.submit}</span>
                    <IconArrowRight />
                  </button>
                  <button
                    type="button"
                    className="rp-btn rp-btn-secondary"
                    data-testid="clear-inputs-btn"
                    onClick={clearInputs}
                  >
                    <span>{copy.request.clearInputs}</span>
                  </button>
                </div>
                <p
                  className="rp-form-status"
                  role="status"
                  aria-live="polite"
                  data-testid="clear-inputs-status"
                >
                  {clearedNotice ? copy.request.inputsCleared : ""}
                </p>
              </div>
            </form>
          </div>
        </section>

        <section
          className="rp-panel"
          data-testid="customer-client-download-section"
          aria-labelledby="rp-download-title"
        >
          <div className="rp-download-head">
            <div className="rp-download-heading">
              <span className="rp-download-icon" aria-hidden="true">
                <IconDownload />
              </span>
              <div>
                <p className="rp-kicker">{copy.download.kicker}</p>
                <h2 id="rp-download-title">{copy.download.heading}</h2>
              </div>
            </div>
            <a
              className="rp-btn rp-btn-ghost rp-handoff"
              href={portalLink("customer", fruit, lang)}
              data-testid="open-customer-client-download"
              onClick={handleCustomerNavigation}
            >
              <IconClient />
              <span>{copy.download.openClient}</span>
              <IconArrowRight />
            </a>
          </div>

          <p className="rp-download-desc">{copy.download.description}</p>

          <div className="rp-download-controls">
            <label className="rp-download-control">
              <span>{copy.download.archLabel}</span>
              <select
                data-testid="download-arch-select"
                value={arch}
                onChange={(event) => setArch(event.target.value as ReleaseArch)}
              >
                {RELEASE_ARCHES.map((option) => (
                  <option key={option} value={option}>
                    {copy.download.archNames[option]}
                  </option>
                ))}
              </select>
            </label>
            <label className="rp-download-control">
              <span>{copy.download.channelLabel}</span>
              <select
                data-testid="download-channel-select"
                value={channel}
                onChange={(event) => setChannel(event.target.value as ReleaseChannel)}
              >
                {RELEASE_CHANNELS.map((option) => (
                  <option key={option} value={option}>
                    {copy.download.channelNames[option]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="rp-platforms">
            {PLATFORMS.map((platformId) => {
              const info = copy.download.platforms[platformId];
              const isRecommended = platform === platformId;
              const selection = selectCustomerRelease(releaseCatalog, { platform: platformId, arch, channel });
              return (
                <article
                  key={platformId}
                  data-testid={`download-card-${platformId}`}
                  className={isRecommended ? "rp-platform is-recommended" : "rp-platform"}
                >
                  <div className="rp-platform-head">
                    <span className="rp-platform-name">
                      <PlatformIcon platform={platformId} />
                      {info.name}
                    </span>
                    {isRecommended ? (
                      <span className="rp-platform-tag">{copy.download.recommended}</span>
                    ) : null}
                  </div>
                  <div className="rp-platform-body">
                    <p className="rp-platform-detail">{info.detail}</p>
                    <p className="rp-platform-req">{info.requirement}</p>
                    {selection.status === "available" ? (
                      <div className="rp-release-meta" data-testid={`download-release-${platformId}`}>
                        <dl className="rp-release-version">
                          <div>
                            <dt>{copy.download.versionLabel}</dt>
                            <dd>{selection.release.version}</dd>
                          </div>
                        </dl>
                        <details className="rp-release-details">
                          <summary>
                            <span>{copy.download.detailsLabel}</span>
                          </summary>
                          <dl className="rp-release-detail-list">
                            <div>
                              <dt>{copy.download.fileNameLabel}</dt>
                              <dd>
                                <code>{selection.release.fileName}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>{copy.download.shaLabel}</dt>
                              <dd>
                                <code>{selection.release.sha256}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>{copy.download.signatureLabel}</dt>
                              <dd>
                                <code>{selection.release.signature.value}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>{copy.download.algorithmLabel}</dt>
                              <dd>
                                <code>{selection.release.signature.algorithm}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>{copy.download.keyIdLabel}</dt>
                              <dd>
                                <code>{selection.release.signature.keyId}</code>
                              </dd>
                            </div>
                          </dl>
                        </details>
                      </div>
                    ) : (
                      <p
                        id={`rp-download-reason-${platformId}`}
                        className="rp-platform-reason"
                        data-testid={`download-reason-${platformId}`}
                      >
                        {copy.download.reasons[selection.reason]}
                      </p>
                    )}
                  </div>
                  {selection.status === "available" ? (
                    <a
                      className="rp-btn rp-btn-primary rp-download-action"
                      href={selection.release.href}
                      download={selection.release.fileName}
                      data-testid={`download-btn-${platformId}`}
                      aria-describedby="rp-download-note"
                    >
                      <IconDownload />
                      <span>{copy.download.buttonAvailable}</span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="rp-btn rp-btn-pending"
                      data-testid={`download-btn-${platformId}`}
                      disabled
                      aria-describedby={`rp-download-reason-${platformId} rp-download-note`}
                    >
                      <IconDownload />
                      <span>{copy.download.buttonPending}</span>
                    </button>
                  )}
                </article>
              );
            })}
          </div>

          <p id="rp-download-note" className="rp-download-note" data-testid="download-unavailable-note" role="note">
            <IconInfo />
            <span>
              <strong>
                {releaseCatalog ? copy.download.noteAvailableTitle : copy.download.noteTitle}
              </strong>{" "}
              — {releaseCatalog ? copy.download.noteAvailableBody : copy.download.noteBody}
            </span>
          </p>
        </section>
      </main>

      <footer className="rp-footer">
        <div className="rp-footer-inner">
          <span>
            <strong>{copy.footer.rights}</strong> · {copy.footer.privacy}
          </span>
          <a
            className="rp-btn rp-btn-ghost rp-handoff"
            href={portalLink("customer", fruit, lang)}
            data-testid="footer-customer-client"
            onClick={handleCustomerNavigation}
          >
            <span>{copy.footer.clientLink}</span>
            <IconArrowRight />
          </a>
        </div>
      </footer>
    </div>
  );
}
