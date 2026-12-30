import { StrictMode, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { consumePortalHandoff, portalLink } from "../lib/portalHandoff";
import "../components/reteDesign.css";
import "./portal.css";

type Lang = "ko" | "en";
type FruitId = "apple" | "banana" | "peach" | "grape" | "pineapple";
type PlatformId = "windows" | "macos" | "linux";
type FieldKey = "name" | "agentCode" | "note";
type ErrorCode = "nameTooLong" | "agentCodeInvalid" | "noteTooLong";
type SubmitStatus = "idle" | "unavailable";

const LANG_KEY = "rete.support.lang";
const FRUITS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PLATFORMS: readonly PlatformId[] = ["windows", "macos", "linux"];
const LANG_OPTIONS: readonly Lang[] = ["ko", "en"];
const FIELD_ORDER: readonly FieldKey[] = ["name", "agentCode", "note"];
const MAX_NAME = 40;
const MAX_NOTE = 500;
const AGENT_CODE_PATTERN = /^\d{6}$/;

interface TopicCopy {
  name: string;
  headline: string;
  description: string;
}

interface StepCopy {
  title: string;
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
  hero: {
    eyebrow: string;
    title: string;
    lead: string;
    trust: readonly string[];
    stepsLabel: string;
    steps: readonly StepCopy[];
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
    assurance: readonly string[];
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
    htmlTitle: "Rete 고객지원",
    brandSuffix: "고객지원",
    brandHomeLabel: "Rete 고객지원 홈",
    headerNavLabel: "바로가기",
    customerClient: "고객 클라이언트",
    languageLabel: "언어 선택",
    langNames: { ko: "한국어", en: "English" },
    hero: {
      eyebrow: "Rete 고객지원 미리보기 · 접수 서버 연결 전",
      title: "어떤 도움이 필요하신가요?",
      lead: "다섯 가지 과일 중 지금 상황과 가장 가까운 항목을 고르세요. 현재는 미리보기 화면이며, 접수 서버가 아직 연결되지 않아 입력한 내용이 전송되거나 저장되지 않습니다.",
      trust: [
        "미리보기에서는 입력한 내용이 전송·저장되지 않습니다",
        "제출해도 접수 번호가 발급되지 않습니다",
        "입력 내용은 이 브라우저에서만 검증됩니다",
      ],
      stepsLabel: "이용 순서",
      steps: [
        { title: "과일 선택", description: "지금 겪는 문제와 가장 가까운 항목을 고릅니다." },
        { title: "내용 작성", description: "성함, 상담원 6자리 코드, 겪고 있는 증상을 선택적으로 간단히 적습니다. 모든 항목은 선택 사항입니다." },
        { title: "미리보기 확인", description: "현재는 접수 서버 연결 전이라 제출해도 실제 전송이나 접수는 이뤄지지 않습니다." },
      ],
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
      assurance: [
        "상담원은 고객이 동의한 동안에만 화면을 볼 수 있습니다.",
        "공유는 언제든 즉시 종료할 수 있습니다.",
      ],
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
      backendNote: "현재 접수 서버가 연결되지 않아 제출해도 실제로 전송·저장되지 않습니다.",
      unavailableTitle: "접수 서버가 아직 연결되지 않았습니다",
      unavailableBody:
        "입력한 내용은 검증을 통과했지만 전송·접수되지는 않았습니다. 접수 번호가 발급되지 않으며, 화면을 떠나면 작성 내용이 사라집니다.",
      errors: {
        nameTooLong: "성함 또는 부서는 40자 이하로 입력해 주세요.",
        agentCodeInvalid: "상담원 지원 코드는 숫자 6자리로 입력해 주세요. (예: 482917)",
        noteTooLong: "내용은 500자 이하로 적어주세요.",
      },
    },
    download: {
      kicker: "고객용 앱",
      heading: "Rete 고객용 클라이언트",
      description:
        "상담원과 화면을 공유할 때 쓰는 데스크톱 클라이언트입니다. 설치 파일 제공 경로가 아직 연결되지 않아 지금은 내려받을 수 없습니다.",
      openClient: "고객 클라이언트 열기",
      noteTitle: "다운로드는 준비 중입니다",
      noteBody:
        "설치 파일과 서명 정보가 아직 게시되지 않았습니다. 파일이 준비되면 아래 버튼이 활성화됩니다.",
      recommended: "이 기기용",
      buttonPending: "다운로드 준비 중",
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
      rights: "Rete 고객지원 포털",
      privacy: "화면 공유는 고객 동의 후 시작되며 언제든 종료할 수 있습니다.",
      clientLink: "고객 클라이언트",
    },
  },
  en: {
    htmlTitle: "Rete Support",
    brandSuffix: "Support",
    brandHomeLabel: "Rete support home",
    headerNavLabel: "Quick links",
    customerClient: "Customer client",
    languageLabel: "Choose language",
    langNames: { ko: "한국어", en: "English" },
    hero: {
      eyebrow: "Rete Support preview · intake server not connected yet",
      title: "What can we help you with?",
      lead: "Pick the fruit that best matches your situation. This is a preview: the intake server isn't connected yet, so anything you enter isn't sent or saved.",
      trust: [
        "Entries aren't sent or stored in this preview",
        "No ticket number is issued yet",
        "Entries are only checked in this browser",
      ],
      stepsLabel: "How it works",
      steps: [
        { title: "Pick a fruit", description: "Choose the topic closest to the problem you're facing." },
        { title: "Add details", description: "Optionally add your name, a six-digit agent code, and a short description. All fields are optional." },
        { title: "Preview status", description: "The intake server isn't connected yet, so nothing is sent or filed when you submit." },
      ],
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
      assurance: [
        "Agents can only see your screen while you consent.",
        "You can stop sharing at any moment.",
      ],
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
      backendNote: "The intake server isn't connected yet, so submitting won't actually send or store anything.",
      unavailableTitle: "The intake server isn't connected yet",
      unavailableBody:
        "Your details passed validation, but nothing was sent or filed. No ticket number was issued, and your text will disappear when you leave this page.",
      errors: {
        nameTooLong: "Keep your name or team at 40 characters or fewer.",
        agentCodeInvalid: "Enter the agent support code as 6 digits (e.g. 482917).",
        noteTooLong: "Keep your message at 500 characters or fewer.",
      },
    },
    download: {
      kicker: "Customer app",
      heading: "Rete customer client",
      description:
        "The desktop client used to share your screen with an agent. The download location isn't wired up yet, so files can't be downloaded right now.",
      openClient: "Open customer client",
      noteTitle: "Downloads are being prepared",
      noteBody:
        "Installer files and signatures haven't been published yet. The buttons below will be enabled once the files are available.",
      recommended: "For this device",
      buttonPending: "Download coming soon",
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
      rights: "Rete Support Portal",
      privacy: "Screen sharing starts only with your consent and can be stopped at any time.",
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

function LogoMark({ size = 26 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${uid}-logo`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#4b8cf0" />
          <stop offset="100%" stopColor="#1f58b8" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#${uid}-logo)`} />
      <path
        d="M10 23V11.6c0-.9.7-1.6 1.6-1.6H18"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M10 17h7.5"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.6"
        strokeLinecap="round"
        opacity="0.72"
      />
      <circle cx="22" cy="10.4" r="3.4" fill="#ffe344" />
    </svg>
  );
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

function IconShield({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="M12 3 5 5.6v5.2c0 4.4 2.9 7.9 7 9.2 4.1-1.3 7-4.8 7-9.2V5.6L12 3Z" />
      <path d="m9 11.6 2.1 2.1L15.2 9.6" />
    </svg>
  );
}

function IconLock({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.4" />
      <path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5" />
      <path d="M12 14.4v2.2" />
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

function FruitArt({ fruit, className }: IconProps & { fruit: FruitId }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  if (fruit === "apple") {
    return (
      <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-apple`} cx="34%" cy="28%" r="78%">
            <stop offset="0%" stopColor="#ff9a86" />
            <stop offset="42%" stopColor="#ee3b46" />
            <stop offset="100%" stopColor="#9d1424" />
          </radialGradient>
          <linearGradient id={`${uid}-leaf`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#8ef0a0" />
            <stop offset="100%" stopColor="#1a8a45" />
          </linearGradient>
        </defs>
        <ellipse cx="48" cy="84" rx="23" ry="5" fill="#000000" opacity="0.28" />
        <path d="M47 31c-3-8 0-15 7-19" fill="none" stroke="#8a5a2c" strokeWidth="4.2" strokeLinecap="round" />
        <path d="M52 20c6-8 18-8 22 2-7 5-16 4-22-2Z" fill={`url(#${uid}-leaf)`} />
        <path
          d="M48 33c-9-7-25-4-28 13-3 19 10 38 24 38 2.2 0 3-2.5 4-2.5s1.8 2.5 4 2.5c14 0 27-19 24-38-3-17-19-20-28-13Z"
          fill={`url(#${uid}-apple)`}
        />
        <path d="M39 34c4 2 8 3 12 1" fill="none" stroke="#7a1020" strokeWidth="2.4" strokeLinecap="round" opacity="0.45" />
        <ellipse cx="34" cy="49" rx="6.5" ry="11" transform="rotate(-20 34 49)" fill="#ffffff" opacity="0.28" />
        <circle cx="31" cy="63" r="2.2" fill="#ffffff" opacity="0.35" />
        <path d="M65 47c4 8 2 19-5 26" fill="none" stroke="#ffc4bb" strokeWidth="2.2" strokeLinecap="round" opacity="0.4" />
      </svg>
    );
  }

  if (fruit === "banana") {
    return (
      <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={`${uid}-front`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#fff7b0" />
            <stop offset="48%" stopColor="#ffd83d" />
            <stop offset="100%" stopColor="#d99a0b" />
          </linearGradient>
          <linearGradient id={`${uid}-back`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#f2c230" />
            <stop offset="100%" stopColor="#b97a0a" />
          </linearGradient>
        </defs>
        <ellipse cx="50" cy="84" rx="27" ry="5" fill="#000000" opacity="0.26" />
        <path
          d="M58 24c12 18 6 42-20 52-6 2-12 2-15-1 4-6 21-13 25-31 2-8 5-15 10-20Z"
          fill={`url(#${uid}-back)`}
        />
        <path
          d="M66 16c18 18 16 50-18 64-14 5-30 4-34-3-1-3 3-5 9-4 25 4 45-15 41-45Z"
          fill={`url(#${uid}-front)`}
        />
        <path d="M65 13l8 4-2 7-8-5Z" fill="#5f3d12" />
        <path d="M68 34c2 18-8 34-31 42" fill="none" stroke="#fffbd6" strokeWidth="3.2" strokeLinecap="round" opacity="0.72" />
        <path d="M72 40c2 17-9 33-30 41" fill="none" stroke="#b97a0a" strokeWidth="1.8" strokeLinecap="round" opacity="0.38" />
        <circle cx="15" cy="77" r="2.8" fill="#5f3d12" />
      </svg>
    );
  }

  if (fruit === "peach") {
    return (
      <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-left`} cx="34%" cy="30%" r="76%">
            <stop offset="0%" stopColor="#fff0cf" />
            <stop offset="36%" stopColor="#ffb27a" />
            <stop offset="74%" stopColor="#ff7f8f" />
            <stop offset="100%" stopColor="#d93a5c" />
          </radialGradient>
          <radialGradient id={`${uid}-right`} cx="62%" cy="30%" r="74%">
            <stop offset="0%" stopColor="#fff3d6" />
            <stop offset="40%" stopColor="#ff9aa8" />
            <stop offset="82%" stopColor="#ef4e6e" />
            <stop offset="100%" stopColor="#b81f45" />
          </radialGradient>
          <linearGradient id={`${uid}-leaf`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#8ef0a0" />
            <stop offset="100%" stopColor="#1a8a45" />
          </linearGradient>
        </defs>
        <ellipse cx="48" cy="87" rx="23" ry="4.5" fill="#000000" opacity="0.26" />
        <path d="M47 28C38 14 22 14 19 25c10 7 21 7 28 3Z" fill={`url(#${uid}-leaf)`} />
        <path d="M49 28c9-16 26-15 29-4-9 7-22 8-29 4Z" fill={`url(#${uid}-leaf)`} />
        <path d="M48 31V15" stroke="#7a4e23" strokeWidth="4" strokeLinecap="round" />
        <path
          d="M48 28C33 21 16 33 18 53c2 19 19 31 30 32 11-1 28-13 30-32 2-20-15-32-30-25Z"
          fill={`url(#${uid}-left)`}
        />
        <path
          d="M49 29c13-5 30 5 30 25 0 17-16 30-31 31 9-14 12-37 1-56Z"
          fill={`url(#${uid}-right)`}
          opacity="0.9"
        />
        <path d="M49 32c7 18 6 36 0 51" fill="none" stroke="#9c1838" strokeWidth="2" strokeLinecap="round" opacity="0.35" />
        <ellipse cx="34" cy="47" rx="7" ry="12" transform="rotate(-16 34 47)" fill="#fff7e6" opacity="0.5" />
        <circle cx="62" cy="45" r="4" fill="#ffffff" opacity="0.28" />
      </svg>
    );
  }

  if (fruit === "grape") {
    const berries: readonly [number, number, number][] = [
      [37, 43, 10.5],
      [48, 43, 11],
      [59, 43, 10.5],
      [30, 55, 10.5],
      [41, 55, 11],
      [52, 55, 10.5],
      [63, 55, 10],
      [36, 67, 10.5],
      [47, 67, 11],
      [58, 67, 10.5],
      [47, 79, 10],
    ];
    return (
      <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-deep`} cx="34%" cy="28%" r="76%">
            <stop offset="0%" stopColor="#c79bf7" />
            <stop offset="40%" stopColor="#7c3aed" />
            <stop offset="84%" stopColor="#4c1d95" />
            <stop offset="100%" stopColor="#2a0a5c" />
          </radialGradient>
          <radialGradient id={`${uid}-berry`} cx="32%" cy="26%" r="78%">
            <stop offset="0%" stopColor="#e2c8ff" />
            <stop offset="38%" stopColor="#a15cf0" />
            <stop offset="82%" stopColor="#6d28b8" />
            <stop offset="100%" stopColor="#3b0f78" />
          </radialGradient>
          <linearGradient id={`${uid}-leaf`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#86e89a" />
            <stop offset="100%" stopColor="#177a3c" />
          </linearGradient>
        </defs>
        <ellipse cx="48" cy="89" rx="21" ry="4.5" fill="#000000" opacity="0.26" />
        <path d="M48 29c0-8 2-14 7-18" fill="none" stroke="#7a4e23" strokeWidth="4" strokeLinecap="round" />
        <path d="M54 16c8-4 13 3 8 8-3 3-8 0-5-4" fill="none" stroke="#2f9d55" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M47 27C36 14 20 16 16 27c9 5 20 5 31 0Z" fill={`url(#${uid}-leaf)`} />
        <path d="M44 26c-8-2-16-2-23 0" fill="none" stroke="#14682f" strokeWidth="1.6" strokeLinecap="round" />
        {berries.map(([cx, cy, r], index) => (
          <g key={index}>
            <circle cx={cx} cy={cy} r={r} fill={`url(#${uid}-${cy < 56 ? "deep" : "berry"})`} />
            <ellipse
              cx={cx - r * 0.34}
              cy={cy - r * 0.36}
              rx={r * 0.28}
              ry={r * 0.18}
              transform={`rotate(-30 ${cx - r * 0.34} ${cy - r * 0.36})`}
              fill="#ffffff"
              opacity={cy < 56 ? 0.28 : 0.44}
            />
          </g>
        ))}
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={`${uid}-body`} cx="38%" cy="30%" r="76%">
          <stop offset="0%" stopColor="#fff08a" />
          <stop offset="45%" stopColor="#f7b81e" />
          <stop offset="100%" stopColor="#c7770a" />
        </radialGradient>
        <linearGradient id={`${uid}-crown`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#9bf2a8" />
          <stop offset="55%" stopColor="#1f8a43" />
          <stop offset="100%" stopColor="#0f5a2b" />
        </linearGradient>
        <clipPath id={`${uid}-clip`}>
          <rect x="25" y="34" width="46" height="52" rx="21" />
        </clipPath>
      </defs>
      <ellipse cx="48" cy="88" rx="22" ry="4.5" fill="#000000" opacity="0.26" />
      <path d="M48 36C42 24 32 17 22 18c6 8 13 14 18 21Z" fill="#167a3a" />
      <path d="M48 36c6-12 16-19 26-18-6 8-13 14-18 21Z" fill="#167a3a" />
      <path d="M48 36C40 22 40 10 48 5c8 5 8 17 0 31Z" fill={`url(#${uid}-crown)`} />
      <path d="M43 37C35 28 27 26 21 30c6 5 13 8 20 10Z" fill="#2fa457" />
      <path d="M53 37c8-9 16-11 22-7-6 5-13 8-20 10Z" fill="#2fa457" />
      <rect x="25" y="34" width="46" height="52" rx="21" fill={`url(#${uid}-body)`} />
      <g clipPath={`url(#${uid}-clip)`} stroke="#8f4f08" strokeWidth="1.5" strokeLinecap="round" opacity="0.45">
        <path d="M30 44 72 78" />
        <path d="M43 36 78 68" />
        <path d="M27 60 62 86" />
        <path d="M74 44 32 78" />
        <path d="M61 36 26 68" />
        <path d="M77 60 42 86" />
      </g>
      <g fill="#fff6b8" opacity="0.65">
        <circle cx="45" cy="50" r="2" />
        <circle cx="57" cy="52" r="1.8" />
        <circle cx="39" cy="61" r="1.6" />
        <circle cx="52" cy="64" r="2" />
        <circle cx="64" cy="62" r="1.6" />
        <circle cx="47" cy="74" r="1.6" />
        <circle cx="59" cy="74" r="1.5" />
      </g>
      <ellipse cx="38" cy="51" rx="4.5" ry="11" transform="rotate(-8 38 51)" fill="#ffffff" opacity="0.25" />
    </svg>
  );
}

const handoff = consumePortalHandoff();

function SupportPortal() {
  const [lang, setLang] = useState<Lang>(() => handoff?.lang ?? detectInitialLanguage());
  const [fruit, setFruit] = useState<FruitId>(handoff?.topic ?? "apple");
  const [values, setValues] = useState<FormValues>({ name: "", agentCode: "", note: "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [status, setStatus] = useState<SubmitStatus>("idle");
  const [platform] = useState<PlatformId>(detectPlatform);
  const nameRef = useRef<HTMLInputElement>(null);
  const agentCodeRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const copy = COPY[lang];
  const topic = copy.topics.items[fruit];
  const noteLength = values.note.length;
  const noteOver = noteLength > MAX_NOTE;

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = COPY[lang].htmlTitle;
    try {
      window.localStorage.setItem(LANG_KEY, lang);
    } catch {
      // Persisting language is a convenience only.
    }
  }, [lang]);

  const updateField = (field: FieldKey, value: string) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (status !== "idle") setStatus("idle");
  };

  const selectFruit = (next: FruitId) => {
    if (next === fruit) return;
    setFruit(next);
    if (status !== "idle") setStatus("idle");
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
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
    <div data-testid="customer-support-portal" className="rete-public">
      <header className="rp-header">
        <div className="rp-header-inner">
          <a className="rp-brand" href="./" aria-label={copy.brandHomeLabel}>
            <LogoMark size={26} />
            <span>Rete</span>
            <span className="rp-brand-suffix">{copy.brandSuffix}</span>
          </a>

          <div className="rp-header-actions">
            <nav aria-label={copy.headerNavLabel}>
              <a
                className="rp-btn rp-btn-ghost"
                href={portalLink("customer", fruit, lang)}
                data-testid="open-customer-client"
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
          </div>
        </div>
      </header>

      <main className="rp-main">
        <section className="rp-hero" aria-labelledby="rp-hero-title">
          <div>
            <p className="rp-eyebrow">
              <span className="rp-eyebrow-dot" aria-hidden="true" />
              {copy.hero.eyebrow}
            </p>
            <h1 id="rp-hero-title">{copy.hero.title}</h1>
            <p className="rp-hero-lead">{copy.hero.lead}</p>
            <ul className="rp-trust">
              {copy.hero.trust.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>

          <aside className="rp-steps" aria-label={copy.hero.stepsLabel}>
            <p className="rp-steps-title">{copy.hero.stepsLabel}</p>
            <ol>
              {copy.hero.steps.map((step, index) => (
                <li key={step.title}>
                  <span className="rp-step-num" aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <div>
                    <strong>{step.title}</strong>
                    <span className="rp-step-desc">{step.description}</span>
                  </div>
                </li>
              ))}
            </ol>
          </aside>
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
                    <FruitArt fruit={fruitId} />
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
                <FruitArt fruit={fruit} />
              </span>
              <p className="rp-kicker">
                {copy.request.summaryKicker} · {topic.name}
              </p>
              <h2 id="rp-request-title">{topic.headline}</h2>
              <p>{topic.description}</p>
              <ul className="rp-assurance">
                {copy.request.assurance.map((line, index) => (
                  <li key={line}>
                    {index === 0 ? <IconShield /> : <IconLock />}
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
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

              <button type="submit" className="rp-btn rp-btn-primary" data-testid="submit-customer-support-btn">
                <span>{copy.request.submit}</span>
                <IconArrowRight />
              </button>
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
              className="rp-btn rp-btn-ghost"
              href={portalLink("customer", fruit, lang)}
              data-testid="open-customer-client-download"
            >
              <IconClient />
              <span>{copy.download.openClient}</span>
              <IconArrowRight />
            </a>
          </div>

          <p className="rp-download-desc">{copy.download.description}</p>

          <div className="rp-platforms">
            {PLATFORMS.map((platformId) => {
              const info = copy.download.platforms[platformId];
              const isRecommended = platform === platformId;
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
                  </div>
                  <button
                    type="button"
                    className="rp-btn rp-btn-pending"
                    data-testid={`download-btn-${platformId}`}
                    disabled
                    aria-describedby="rp-download-note"
                  >
                    <IconDownload />
                    <span>{copy.download.buttonPending}</span>
                  </button>
                </article>
              );
            })}
          </div>

          <p id="rp-download-note" className="rp-download-note" data-testid="download-unavailable-note" role="note">
            <IconInfo />
            <span>
              <strong>{copy.download.noteTitle}</strong> — {copy.download.noteBody}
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
            className="rp-footer-link"
            href={portalLink("customer", fruit, lang)}
            data-testid="footer-customer-client"
          >
            <span>{copy.footer.clientLink}</span>
            <IconArrowRight />
          </a>
        </div>
      </footer>
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <SupportPortal />
    </StrictMode>,
  );
}
