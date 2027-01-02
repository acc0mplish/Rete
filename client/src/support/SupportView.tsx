import { useEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import { flushSync } from "react-dom";
import { portalLink } from "../lib/portalHandoff";
import { brandDisplayName, brandIconSrc } from "../lib/branding";
import { FALLBACK_PRODUCT_NAME } from "../lib/app-info";
import { FruitIllustration } from "../customer/FruitIllustrations";
import {
  SupportTicketError,
  available as supportAvailable,
  clearKey as clearTicketKey,
  ensureKey as ensureTicketKey,
  forgetHostStop,
  isTicketHostStopPending,
  readHostStopId,
  readKey as readTicketKey,
  rememberHostStop,
  ticket as sendTicket,
  type Permissions,
  type Ticket,
  type TicketState,
} from "../lib/supportTicket";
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
type FieldKey = "name" | "note";
type ErrorCode = "nameTooLong" | "noteTooLong";
type SubmitStatus = "idle" | "unavailable";
type ServiceState = "checking" | "enabled" | "disabled";
type BusyAction = "none" | "submit" | "refresh" | "cancel";
type FlowErrorKind = "invalid" | "missing" | "conflict" | "limited" | "generic" | "network" | "refresh" | "cancel" | "restore";
type NoticeKind = "restored" | "refreshed" | "cancelled";
type PermissionKey = keyof Permissions;

const TERMINAL_STATES: readonly TicketState[] = ["cancelled", "closed", "expired"];
const LANG_KEY = "rete.support.lang";
const FRUITS: readonly FruitId[] = ["apple", "banana", "peach", "grape", "pineapple"];
const PLATFORMS: readonly PlatformId[] = ["windows", "macos", "linux"];
const FIELD_ORDER: readonly FieldKey[] = ["name", "note"];
const BRAND_NAME = brandDisplayName(FALLBACK_PRODUCT_NAME);
const MAX_NAME = 40;
const MAX_NOTE = 500;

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

interface ReceiptCopy {
  title: string;
  stateLabel: string;
  hostStateLabel: string;
  hostConnected: string;
  topicLabel: string;
  createdLabel: string;
  expiresLabel: string;
  permissionsTitle: string;
  permissionNames: Record<PermissionKey, string>;
  permissionOff: string;
  noPermissions: string;
  noAccessNote: string;
  states: Record<string, string>;
  hints: Record<string, string>;
  refresh: string;
  refreshing: string;
  cancel: string;
  cancelling: string;
  newRequest: string;
  restored: string;
  refreshed: string;
  cancelled: string;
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
    enabledEyebrow: string;
    enabledLead: string;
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
    noteLabel: string;
    notePlaceholder: string;
    submit: string;
    clearInputs: string;
    inputsCleared: string;
    discardConfirm: string;
    backendNote: string;
    unavailableTitle: string;
    unavailableBody: string;
    enabledIntro: string;
    submitting: string;
    retrySubmit: string;
    flowErrors: Record<FlowErrorKind, string>;
    receipt: ReceiptCopy;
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
    privacyEnabled: string;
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
      lead: "원격지원 요청 방법, 진행 절차, 자주 묻는 질문, 고객용 앱 다운로드까지 한곳에서 확인하세요. 현재는 미리보기 화면이며, 접수 서버가 아직 연결되지 않아 입력한 내용이 전송되거나 저장되지 않습니다.",
      enabledEyebrow: `${BRAND_NAME} 고객지원 · 접수 서버 연결됨`,
      enabledLead: "원격지원 요청 방법, 진행 절차, 자주 묻는 질문, 고객용 앱 다운로드를 한곳에서 확인하세요. 요청을 보내면 이 탭에서 진행 상태를 확인할 수 있으며, 상담원이 연결을 요청하고 내가 허용하기 전까지는 아무도 내 기기를 제어할 수 없습니다.",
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
        "입력한 내용은 검증을 통과했지만 전송·접수되지는 않았습니다. 입력 내용은 이 탭의 메모리에만 남아 다시 시도할 수 있고 화면을 떠나면 사라집니다.",
      enabledIntro:
        "모든 항목은 선택 사항입니다. 접수 후 진행 상태는 이 탭에서만 확인할 수 있으니 이 탭을 닫지 마세요. 화면 공유와 기기 제어는 내가 직접 허용한 뒤에만 시작됩니다.",
      submitting: "보내는 중…",
      retrySubmit: "같은 요청 다시 보내기",
      flowErrors: {
        invalid: "입력 내용을 확인한 뒤 다시 시도해 주세요.",
        missing: "이 탭의 접수 정보를 찾을 수 없습니다. 새 요청을 시작해 주세요.",
        conflict: "요청이 이미 처리되어 상태가 바뀌었습니다. 상태를 새로고침해 주세요.",
        limited: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
        generic: "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
        network: "네트워크 응답을 확인할 수 없습니다. 요청이 이미 접수되었을 수 있으니, 버튼을 눌러 같은 요청을 다시 보내 안전하게 확인해 주세요.",
        refresh: "상태를 새로고침하지 못했습니다. 잠시 후 다시 시도해 주세요.",
        cancel: "요청을 취소하지 못했습니다. 상태를 새로고침한 뒤 다시 시도해 주세요.",
        restore: "이전 접수 상태를 불러오지 못했습니다. 상태 새로고침으로 다시 확인해 주세요.",
      },
      receipt: {
        title: "접수 현황",
        stateLabel: "진행 상태",
        hostStateLabel: "기기 연결",
        hostConnected: "연결 확인됨",
        topicLabel: "선택한 주제",
        createdLabel: "접수 시각",
        expiresLabel: "만료 시각",
        permissionsTitle: "내가 허용한 항목",
        permissionNames: {
          allowViewScreen: "화면 보기",
          allowMouseKeyboard: "마우스·키보드 조작",
          allowFileClipboard: "파일·클립보드",
          enablePrivacyScreen: "개인정보 보호 화면",
        },
        permissionOff: "허용 안 함",
        noPermissions: "아직 허용한 항목이 없습니다. 기본값은 아무 권한도 허용하지 않으며, 직접 허용한 항목만 적용됩니다.",
        noAccessNote:
          "접수만으로 원격 기기 제어 권한이 자동으로 부여되지는 않습니다. 상담원이 연결을 요청할 때 내가 직접 허용한 항목만 적용되며, 상담원이 바뀌면 새 동의가 필요합니다.",
        states: {
          waiting: "대기 중",
          assigned: "상담원 배정됨",
          active: "상담 처리 중",
          cancelled: "취소됨",
          closed: "종료됨",
          expired: "만료됨",
          consentPending: "새 동의 대기 중",
          cancelPending: "취소 처리 중",
          stopPending: "연결 종료 처리 중",
          hostStopPending: "기기 종료 확인 대기 중",
          unknown: "상태 확인 필요",
        },
        hints: {
          waiting: "상담원 배정을 기다리고 있습니다. 이 화면에서 상태를 새로고침할 수 있습니다.",
          assigned: "상담원이 배정되었습니다. 연결을 요청하면 내가 허용할 항목을 직접 확인하세요.",
          active: "상담원이 요청을 처리하고 있습니다. 화면 공유와 기기 제어는 내가 허용한 항목에 한해서만 적용됩니다.",
          cancelled: "이 요청은 취소되었습니다. 새 요청을 시작할 수 있습니다.",
          closed: "이 요청은 종료되었습니다. 새 요청을 시작할 수 있습니다.",
          expired: "이 요청은 만료되었습니다. 새 요청을 시작할 수 있습니다.",
          consentPending:
            "상담원이 변경되어 새 동의가 필요합니다. 내가 허용할 항목을 다시 확인해 주세요. 새 동의를 허용하기 전까지는 새 상담원이 기기를 제어할 수 없습니다.",
          cancelPending: "요청 취소를 처리하고 있습니다. 처리가 끝나면 상태를 새로고침해 주세요.",
          stopPending: "기기 연결 종료를 처리하고 있습니다. 종료가 확인되면 상태를 새로고침해 주세요.",
          hostStopPending:
            "요청은 종료되었지만 기기 연결이 완전히 멈췄다는 확인을 기다리고 있습니다. 기기 종료가 확인될 때까지 새 요청을 시작할 수 없습니다.",
          unknown: "상태를 새로고침해 최신 정보를 확인해 주세요.",
        },
        refresh: "상태 새로고침",
        refreshing: "새로고침 중…",
        cancel: "요청 취소",
        cancelling: "취소 중…",
        newRequest: "새 요청 시작",
        restored: "이 탭의 접수 현황을 불러왔습니다.",
        refreshed: "최신 상태로 새로고침했습니다.",
        cancelled: "요청을 취소했습니다.",
      },
      errors: {
        nameTooLong: "성함 또는 부서는 40자 이하로 입력해 주세요.",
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
      privacyEnabled: "입력한 이름과 내용은 접수 요청에만 사용되며, 접수 현황은 이 탭에서만 확인할 수 있습니다.",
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
      lead: "Find remote support request steps, the support process, frequently asked questions, and customer app downloads in one place. This is a preview: the intake server isn't connected yet, so anything you enter isn't sent or saved.",
      enabledEyebrow: `${BRAND_NAME} Support · intake server connected`,
      enabledLead: "Find remote support request steps, the support process, frequently asked questions, and customer app downloads in one place. After you send a request, you can check its progress in this tab. Nobody can control your device until an agent requests a connection and you allow it.",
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
        "Your details passed validation, but nothing was sent or filed. Your text stays only in this tab's memory for a retry and disappears when you leave this page.",
      enabledIntro:
        "All fields are optional. After you submit, progress is shown only in this tab, so keep it open. Screen sharing and device control start only after you explicitly allow them.",
      submitting: "Sending…",
      retrySubmit: "Retry the same request",
      flowErrors: {
        invalid: "Check your details and try again.",
        missing: "We couldn't find the ticket from this tab. Start a new request.",
        conflict: "This request was already handled elsewhere. Refresh its status.",
        limited: "Too many requests. Please try again shortly.",
        generic: "We couldn't process the request. Please try again shortly.",
        network: "We couldn't confirm the network response. Your request may already be filed, so press the button again to safely retry the same request.",
        refresh: "Couldn't refresh the status. Please try again shortly.",
        cancel: "Couldn't cancel the request. Refresh the status, then try again.",
        restore: "Couldn't load the earlier ticket status. Use Refresh status to check again.",
      },
      receipt: {
        title: "Ticket status",
        stateLabel: "Status",
        hostStateLabel: "Device connection",
        hostConnected: "Connected",
        topicLabel: "Selected topic",
        createdLabel: "Filed at",
        expiresLabel: "Expires at",
        permissionsTitle: "What you've allowed",
        permissionNames: {
          allowViewScreen: "View screen",
          allowMouseKeyboard: "Mouse and keyboard control",
          allowFileClipboard: "Files and clipboard",
          enablePrivacyScreen: "Privacy screen",
        },
        permissionOff: "Not allowed",
        noPermissions: "You haven't allowed anything yet. By default no permissions are granted; only what you explicitly allow applies.",
        noAccessNote:
          "A request alone never grants remote control automatically. Only the items you explicitly allow when an agent requests a connection apply, and a new consent is required after an agent change.",
        states: {
          waiting: "Waiting",
          assigned: "Agent assigned",
          active: "Handling request",
          cancelled: "Cancelled",
          closed: "Closed",
          expired: "Expired",
          consentPending: "Waiting for new consent",
          cancelPending: "Cancelling request",
          stopPending: "Stopping connection",
          hostStopPending: "Waiting for device stop confirmation",
          unknown: "Status needs review",
        },
        hints: {
          waiting: "Waiting for an agent to be assigned. You can refresh the status on this screen.",
          assigned: "An agent has been assigned. When they request a connection, review and allow each item yourself.",
          active: "An agent is handling your request. Screen sharing and device control apply only to the permissions you allow.",
          cancelled: "This request was cancelled. You can start a new request.",
          closed: "This request was closed. You can start a new request.",
          expired: "This request expired. You can start a new request.",
          consentPending:
            "The agent changed, so a new consent is needed. Review the permissions you want to allow again. The new agent can't control your device until you consent.",
          cancelPending: "Cancelling your request. Refresh the status once processing finishes.",
          stopPending: "Stopping the device connection. Refresh the status to confirm once it has stopped.",
          hostStopPending:
            "The request has ended, but we're still waiting for the device connection to confirm it stopped. You can't start a new request until the stop is confirmed.",
          unknown: "Refresh the status to check the latest update.",
        },
        refresh: "Refresh status",
        refreshing: "Refreshing…",
        cancel: "Cancel request",
        cancelling: "Cancelling…",
        newRequest: "Start a new request",
        restored: "Loaded the ticket status for this tab.",
        refreshed: "Refreshed to the latest status.",
        cancelled: "Request cancelled.",
      },
      errors: {
        nameTooLong: "Keep your name or team at 40 characters or fewer.",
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
      privacyEnabled: "Your name and message are used only for this request, and the request status is shown only in this tab.",
      clientLink: "Customer client",
    },
  },
};

interface SupportInfoCopy {
  navLabel: string;
  nav: {
    guide: string;
    faq: string;
    downloads: string;
    request: string;
  };
  panel: {
    title: string;
    facts: Array<{ label: string; value: string }>;
    primaryCta: string;
    secondaryCta: string;
  };
  stats: Array<{ value: string; label: string; detail: string }>;
  guide: {
    eyebrow: string;
    title: string;
    intro: string;
    steps: Array<{ step: string; title: string; detail: string }>;
    note: string;
  };
  faq: {
    eyebrow: string;
    title: string;
    intro: string;
    items: Array<{ question: string; answer: string }>;
  };
}

const SUPPORT_INFO: Record<Lang, SupportInfoCopy> = {
  ko: {
    navLabel: "고객지원 포털 메뉴",
    nav: {
      guide: "이용 안내",
      faq: "자주 묻는 질문",
      downloads: "다운로드",
      request: "원격지원 요청",
    },
    panel: {
      title: "고객지원 한눈에 보기",
      facts: [
        { label: "온라인 접수", value: "24시간 접수 · 접수된 요청은 24시간 보관" },
        { label: "지원 절차", value: "도움 유형 선택 → 요청 작성 → 상담원 연결" },
        { label: "권한 보호", value: "상담을 시작할 때 내가 허용한 권한만 적용" },
        { label: "요청 확인", value: "도움 유형과 요청 내용으로 상담원이 확인" },
      ],
      primaryCta: "원격지원 요청 시작",
      secondaryCta: "이용 안내 보기",
    },
    stats: [
      { value: "5", label: "도움 유형", detail: "상황에 맞는 맞춤 안내" },
      { value: "4단계", label: "진행 절차", detail: "유형 선택부터 상담 종료까지" },
      { value: "3 OS", label: "고객용 앱", detail: "Windows · macOS · Linux" },
      { value: "24시간", label: "요청 보관", detail: "접수 후 이 탭에서 상태 확인" },
    ],
    guide: {
      eyebrow: "이용 안내",
      title: "원격지원은 이렇게 진행됩니다",
      intro:
        "요청 전에 준비할 내용과 접수 후 진행 순서를 먼저 확인하세요. 모든 입력 항목은 선택 사항이며, 요청만으로 원격 제어 권한이 자동으로 부여되지는 않습니다.",
      steps: [
        {
          step: "01",
          title: "도움 유형 선택",
          detail: "화면·성능, 네트워크·장치, 설치·설정, 로그인·보안, 화면 공유 중 가장 가까운 항목을 고릅니다.",
        },
        {
          step: "02",
          title: "요청 내용 작성",
          detail: "성함 또는 부서와 증상을 적고 지원 요청을 보냅니다.",
        },
        {
          step: "03",
          title: "접수 현황 확인",
          detail: "대기·배정·처리 상태를 이 탭에서 확인하고, 필요하면 요청을 취소하거나 새로고침합니다.",
        },
        {
          step: "04",
          title: "권한 확인 후 연결",
          detail: "상담원이 연결을 요청하면 내가 직접 허용한 항목만 공유됩니다. 화면 보기, 마우스·키보드 조작, 파일·클립보드, 프라이버시 가림을 직접 고릅니다.",
        },
      ],
      note:
        "요청 현황은 이 탭에만 남으므로 접수 후에는 탭을 닫지 마세요. 비밀번호나 인증 코드는 상담원에게 알려줄 필요가 없습니다.",
    },
    faq: {
      eyebrow: "도움말",
      title: "자주 묻는 질문",
      intro: "접수 전에 가장 많이 확인하는 내용을 모았습니다.",
      items: [
        {
          question: "원격지원 요청은 어떻게 보내나요?",
          answer:
            "도움 유형을 고른 뒤 요청 양식에 선택 항목을 적고 지원 요청 보내기를 누르세요. 접수되면 진행 상태가 이 탭에 표시됩니다.",
        },
        {
          question: "요청을 취소하거나 새로 시작하려면 어떻게 하나요?",
          answer:
            "접수된 요청은 요청 취소를 누르고, 취소·종료·만료된 요청은 새 요청 시작으로 다시 접수할 수 있습니다.",
        },
        {
          question: "내 화면은 언제 볼 수 있나요?",
          answer:
            "상담원이 연결을 요청하고 내가 직접 허용한 권한 범위에서만 화면이 공유됩니다. 요청만으로 제어 권한이 자동으로 생기지 않습니다.",
        },
        {
          question: "상담원은 내 요청을 어떻게 확인하나요?",
          answer: "선택한 도움 유형과 요청 내용, 내가 허용한 권한을 보고 확인합니다.",
        },
        {
          question: "요청은 얼마나 유지되나요?",
          answer: "접수된 요청은 접수 시점부터 24시간 동안 보관되며, 만료되면 새 요청을 시작할 수 있습니다.",
        },
        {
          question: "고객용 앱은 어디서 받나요?",
          answer:
            "아래 다운로드 영역에서 운영체제·아키텍처·배포 채널을 고르세요. 게시된 고객용 패키지만 표시되며, 브라우저에서 고객 클라이언트를 바로 열 수도 있습니다.",
        },
      ],
    },
  },
  en: {
    navLabel: "Support portal menu",
    nav: {
      guide: "How it works",
      faq: "FAQ",
      downloads: "Downloads",
      request: "Request support",
    },
    panel: {
      title: "Support at a glance",
      facts: [
        { label: "Online intake", value: "Open 24/7 · submitted requests kept for 24 hours" },
        { label: "Support flow", value: "Pick a topic → write a request → connect with an agent" },
        { label: "Permission safety", value: "An agent controls only the permissions you allow" },
        { label: "Request review", value: "Agents review your topic and request details" },
      ],
      primaryCta: "Start a support request",
      secondaryCta: "Read the guide",
    },
    stats: [
      { value: "5", label: "Help topics", detail: "Guided categories for your issue" },
      { value: "4 steps", label: "Process", detail: "From topic selection to session end" },
      { value: "3 OS", label: "Customer apps", detail: "Windows · macOS · Linux" },
      { value: "24 hours", label: "Request lifetime", detail: "Track status in this tab" },
    ],
    guide: {
      eyebrow: "How it works",
      title: "How remote support works",
      intro:
        "Check what to prepare and what happens after you submit. Every form field is optional, and sending a request never grants remote control automatically.",
      steps: [
        {
          step: "01",
          title: "Choose a help topic",
          detail: "Pick the closest match: display & speed, network & devices, install & setup, sign-in & security, or screen sharing.",
        },
        {
          step: "02",
          title: "Describe the request",
          detail: "Add your name or team and what you see, then send the request.",
        },
        {
          step: "03",
          title: "Track the request",
          detail: "Check waiting, assigned, or handling status in this tab. Refresh the status or cancel the request when needed.",
        },
        {
          step: "04",
          title: "Review permissions",
          detail: "Only the permissions you explicitly allow are shared when an agent requests a connection: screen view, mouse & keyboard control, files & clipboard, and privacy screen.",
        },
      ],
      note:
        "Request details live only in this tab, so keep it open after submitting. Never share your password or sign-in codes with an agent.",
    },
    faq: {
      eyebrow: "Help",
      title: "Frequently asked questions",
      intro: "The answers people check most often before sending a request.",
      items: [
        {
          question: "How do I send a remote support request?",
          answer:
            "Choose a help topic, fill in the optional request fields, and select Send support request. Your progress status appears in this tab after intake.",
        },
        {
          question: "How do I cancel or start a new request?",
          answer:
            "Use Cancel request for a submitted request. Once it is cancelled, closed, or expired, use Start a new request.",
        },
        {
          question: "When can an agent see my screen?",
          answer:
            "Only when an agent requests a connection and you explicitly allow it, within those permissions. Sending a request does not grant control automatically.",
        },
        {
          question: "How does an agent review my request?",
          answer: "An agent reviews the help topic you chose, your request details, and the permissions you allowed.",
        },
        {
          question: "How long is a request kept?",
          answer: "A submitted request is kept for 24 hours from intake. Once it expires, you can start a new request.",
        },
        {
          question: "Where do I download the customer app?",
          answer:
            "Use the download section below to choose your OS, architecture, and channel. Only published customer packages are shown, and you can also open the customer client in a browser.",
        },
      ],
    },
  },
};

interface FormValues {
  name: string;
  note: string;
}

type FieldErrors = Partial<Record<FieldKey, ErrorCode>>;

const EMPTY_VALUES: FormValues = { name: "", note: "" };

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
  const note = values.note.trim();
  if (name.length > MAX_NAME) errors.name = "nameTooLong";
  if (note.length > MAX_NOTE) errors.note = "noteTooLong";
  return errors;
}

const PERMISSION_ORDER: readonly PermissionKey[] = [
  "allowViewScreen",
  "allowMouseKeyboard",
  "allowFileClipboard",
  "enablePrivacyScreen",
];

function hasLivePermissionGrant(record: Ticket | null, nowMs: number): boolean {
  if (!record) return false;
  if (record.consentState !== "granted") return false;
  if (typeof record.ownerId !== "string" || record.ownerId.length === 0) return false;
  if (TERMINAL_STATES.includes(record.state)) return false;
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= nowMs) return false;
  if (
    typeof record.codeExpiresAt !== "number" ||
    !Number.isFinite(record.codeExpiresAt) ||
    record.codeExpiresAt <= nowMs
  ) {
    return false;
  }
  return true;
}

function isHostStoppedConfirmation(record: Ticket): boolean {
  if (TERMINAL_STATES.includes(record.state) && record.hostState === "stopped") return true;
  // A revoked active session can report stopped while the ticket is still assigned.
  return record.hostState === "stopped";
}

function classifyTicketError(error: unknown): FlowErrorKind {
  if (error instanceof SupportTicketError) {
    if (error.uncertain || error.code === "network") return "network";
    if (error.status === 400 || error.status === 422) return "invalid";
    if (error.status === 404 || error.status === 410) return "missing";
    if (error.status === 409) return "conflict";
    if (error.status === 429) return "limited";
    return "generic";
  }
  return "generic";
}

interface ReceiptMetadata {
  hostState?: string;
  consentState?: string;
  transferState?: string;
  stopState?: string;
  cancelState?: string;
  consentPending?: boolean;
  awaitingConsent?: boolean;
  needsConsent?: boolean;
  requiresConsent?: boolean;
  transferPending?: boolean;
  cancelPending?: boolean;
  cancelling?: boolean;
  canceling?: boolean;
  cancelRequested?: boolean;
  stopPending?: boolean;
  stopping?: boolean;
  stopRequested?: boolean;
}

function receiptMetadata(record: Ticket): ReceiptMetadata {
  return record as Ticket & ReceiptMetadata;
}

function requestIdentityOf(record: Ticket | null): string | null {
  return record ? record.id : null;
}

function normalizeReceiptToken(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\s_-]+/g, "").toLowerCase() : "";
}

function isReceiptCancelPending(meta: ReceiptMetadata, state: string): boolean {
  const cancelPattern = /^(cancel(pending|requested)|(pending|requested)cancel|cancell?ing)$/;
  const cancelState = normalizeReceiptToken(meta.cancelState);
  return (
    meta.cancelPending === true ||
    meta.cancelling === true ||
    meta.canceling === true ||
    meta.cancelRequested === true ||
    cancelPattern.test(state) ||
    cancelPattern.test(cancelState) ||
    /^(pending|requested|awaiting)$/.test(cancelState)
  );
}

function isReceiptStopPending(meta: ReceiptMetadata, state: string): boolean {
  const stopPattern = /^(stop(pending|requested)|(pending|requested)stop|stopping)$/;
  return (
    meta.stopPending === true ||
    meta.stopping === true ||
    meta.stopRequested === true ||
    stopPattern.test(state) ||
    stopPattern.test(normalizeReceiptToken(meta.stopState)) ||
    stopPattern.test(normalizeReceiptToken(meta.hostState))
  );
}

function isReceiptConsentPending(meta: ReceiptMetadata, state: string): boolean {
  const consentPattern =
    /^((awaiting|pending|required|need|needs|needed|requested)consent|consent(awaiting|pending|required|needed|requested))$/;
  const transferPattern =
    /^(transfer|transferring|transferred|transferpending|pendingtransfer|transferawaiting|awaitingtransfer|transferrequired|requiredtransfer|transferconsent|consenttransfer)$/;
  const consentState = normalizeReceiptToken(meta.consentState);
  const transferState = normalizeReceiptToken(meta.transferState);
  const hostState = normalizeReceiptToken(meta.hostState);
  return (
    meta.consentPending === true ||
    meta.awaitingConsent === true ||
    meta.needsConsent === true ||
    meta.requiresConsent === true ||
    meta.transferPending === true ||
    consentPattern.test(state) ||
    transferPattern.test(state) ||
    consentPattern.test(hostState) ||
    transferPattern.test(hostState) ||
    transferPattern.test(transferState) ||
    /^(pending|required|awaiting|waiting|needed|requested|consentpending|pendingconsent)$/.test(consentState)
  );
}

function resolveReceiptState(record: Ticket, meta: ReceiptMetadata): string {
  const state = normalizeReceiptToken(record.state);
  if (isTicketHostStopPending(record)) return "hostStopPending";
  if (state === "cancelled" || state === "canceled") return "cancelled";
  if (state === "closed" || state === "expired") return state;
  if (isReceiptCancelPending(meta, state)) return "cancelPending";
  if (isReceiptStopPending(meta, state)) return "stopPending";
  if (isReceiptConsentPending(meta, state)) return "consentPending";
  if (state === "waiting" || state === "assigned" || state === "active") return state;
  return "unknown";
}

function isoOrUndefined(epochMs: number): string | undefined {
  try {
    return new Date(epochMs).toISOString();
  } catch {
    return undefined;
  }
}

function formatMoment(epochMs: number, lang: Lang): string {
  try {
    return new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString();
  }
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

function IconLanguage({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.8" />
      <path d="M3.4 12h17.2" />
      <path d="M12 3.2c2.6 2.5 4 5.5 4 8.8s-1.4 6.3-4 8.8c-2.6-2.5-4-5.5-4-8.8s1.4-6.3 4-8.8Z" />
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
  const [service, setService] = useState<ServiceState>("checking");
  const [ticketRecord, setTicketRecord] = useState<Ticket | null>(null);
  const [busy, setBusy] = useState<BusyAction>("none");
  const [flowError, setFlowError] = useState<FlowErrorKind | null>(null);
  const [notice, setNotice] = useState<NoticeKind | null>(null);
  const [gated, setGated] = useState(false);
  const [permissionNow, setPermissionNow] = useState(() => Date.now());
  const busyRef = useRef(false);
  const pinnedRef = useRef<{ key: string; requestIdentity: string } | null>(null);
  const pendingStopRef = useRef<{ key: string; requestIdentity: string } | null>(null);
  const generationRef = useRef(0);
  const gateRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const copy = COPY[lang];
  const topic = copy.topics.items[fruit];
  const noteLength = values.note.length;
  const noteOver = noteLength > MAX_NOTE;
  const isDirty = values.name !== "" || values.note !== "";
  const serviceEnabled = service === "enabled";
  const isTerminal = ticketRecord !== null && TERMINAL_STATES.includes(ticketRecord.state);
  const isBusy = busy !== "none";
  const receiptMeta = ticketRecord ? receiptMetadata(ticketRecord) : null;
  const liveNow = Math.max(permissionNow, Date.now());

  const hasPendingStop = (key: string | null, identity?: string | null): boolean => {
    if (!key) return false;
    const pending = pendingStopRef.current;
    if (pending && pending.key === key) {
      if (identity === undefined) return true;
      if (pending.requestIdentity === identity) return true;
    }
    const storedId = readHostStopId(key);
    if (storedId === null) return false;
    if (identity === undefined) return true;
    return storedId === identity;
  };

  const forgetPendingFor = (key: string) => {
    const pending = pendingStopRef.current;
    if (pending && pending.key === key) {
      forgetHostStop(key, pending.requestIdentity);
      pendingStopRef.current = null;
    }
    const storedId = readHostStopId(key);
    if (storedId !== null) {
      forgetHostStop(key, storedId);
    }
  };

  const currentPrivateKey = readTicketKey();
  const visibleIdentity = ticketRecord ? requestIdentityOf(ticketRecord) : null;
  const pinnedTicket = pinnedRef.current;
  const retainedPending =
    (ticketRecord !== null &&
      (ticketRecord.hostState === "stopping" || ticketRecord.hostState === "failed")) ||
    (ticketRecord !== null &&
      currentPrivateKey !== null &&
      visibleIdentity !== null &&
      pinnedTicket !== null &&
      pinnedTicket.key === currentPrivateKey &&
      pinnedTicket.requestIdentity === visibleIdentity &&
      hasPendingStop(currentPrivateKey, visibleIdentity));
  const hostStopPending =
    ticketRecord !== null && (isTicketHostStopPending(ticketRecord) || retainedPending);
  const receiptStatus =
    ticketRecord && receiptMeta
      ? retainedPending
        ? isTerminal
          ? "hostStopPending"
          : "stopPending"
        : resolveReceiptState(ticketRecord, receiptMeta)
      : "";
  const receiptStateLabel =
    ticketRecord && retainedPending && !isTerminal
      ? copy.request.receipt.states[ticketRecord.state]
      : receiptStatus
        ? copy.request.receipt.states[receiptStatus]
        : "";
  const receiptHint = receiptStatus ? copy.request.receipt.hints[receiptStatus] : "";
  const hostConnected = receiptMeta?.hostState === "connected";
  const permissionsAllowed = ticketRecord !== null && hasLivePermissionGrant(ticketRecord, liveNow);
  const hasAllowedPermission =
    ticketRecord !== null &&
    permissionsAllowed &&
    PERMISSION_ORDER.some((permission) => ticketRecord.permissions[permission] === true);

  const setGate = (next: boolean) => {
    gateRef.current = next;
    setGated(next);
  };

  // Records pending host-stop evidence only while the request is visible and
  // still bound to this key, and clears it only on a matching stopped confirmation.
  const observeTicket = (key: string, record: Ticket) => {
    const identity = requestIdentityOf(record) ?? "";
    if (
      isTicketHostStopPending(record) ||
      record.hostState === "stopping" ||
      record.hostState === "failed"
    ) {
      pendingStopRef.current = { key, requestIdentity: identity };
      rememberHostStop(key, identity);
      return;
    }
    const storedId = readHostStopId(key);
    const current =
      pendingStopRef.current &&
      pendingStopRef.current.key === key &&
      pendingStopRef.current.requestIdentity === identity
        ? pendingStopRef.current
        : storedId !== null && storedId === identity
          ? { key, requestIdentity: storedId }
          : pendingStopRef.current;
    if (
      current &&
      current.key === key &&
      current.requestIdentity === identity &&
      isHostStoppedConfirmation(record)
    ) {
      pendingStopRef.current = null;
      forgetHostStop(key, identity);
    }
  };

  useEffect(() => {
    if (!serviceEnabled || !ticketRecord) return;
    const record = ticketRecord;
    const now = Date.now();
    const deadlines = [record.expiresAt, record.codeExpiresAt].filter(
      (deadline): deadline is number =>
        typeof deadline === "number" && Number.isFinite(deadline) && deadline > now,
    );
    if (deadlines.length === 0) return;
    const nextDeadline = Math.min(...deadlines);
    const timer = window.setTimeout(
      () => setPermissionNow(Math.max(Date.now(), nextDeadline)),
      Math.max(nextDeadline - now + 1, 1),
    );
    return () => window.clearTimeout(timer);
  }, [serviceEnabled, ticketRecord]);

  // Reloads the ticket for whichever key is currently persistent in this tab.
  // Used after a persisted pageshow so stale cached state is never mutated.
  const restoreCurrentKey = async (gen: number) => {
    if (busyRef.current || generationRef.current !== gen) return;
    const key = readTicketKey();
    if (!key) {
      if (generationRef.current !== gen) return;
      const pending = pendingStopRef.current;
      if (pending) forgetPendingFor(pending.key);
      const pinned = pinnedRef.current;
      if (pinned) forgetPendingFor(pinned.key);
      pendingStopRef.current = null;
      pinnedRef.current = null;
      setTicketRecord(null);
      setFlowError(null);
      setNotice(null);
      setGate(false);
      return;
    }
    busyRef.current = true;
    setBusy("refresh");
    setFlowError(null);
    setNotice(null);
    try {
      const restored = await sendTicket({ action: "status", key });
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("restore");
        return;
      }
      observeTicket(key, restored);
      pinnedRef.current = { key, requestIdentity: requestIdentityOf(restored) ?? "" };
      setTicketRecord(restored);
      setFlowError(null);
      setNotice("restored");
      setGate(false);
    } catch (error) {
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("restore");
        return;
      }
      const classified = classifyTicketError(error);
      if (classified === "missing" && !hasPendingStop(key)) {
        // The current key is verified above and no host stop is pending, so dropping it is safe.
        clearTicketKey();
        forgetPendingFor(key);
        pinnedRef.current = null;
        setTicketRecord(null);
        setFlowError(null);
        setNotice(null);
        setGate(false);
      } else {
        // Pending host-stop evidence or a transient/unsupported error: keep the key,
        // keep stale private data hidden, and require an explicit successful retry.
        setTicketRecord(null);
        setFlowError("restore");
        setGate(true);
      }
    } finally {
      if (generationRef.current === gen) {
        busyRef.current = false;
        setBusy("none");
      }
    }
  };

  useEffect(() => {
    let cancelled = false;
    const gen = generationRef.current;
    const probe = async () => {
      const ok = await supportAvailable();
      if (cancelled || generationRef.current !== gen) return;
      if (!ok) {
        setService("disabled");
        return;
      }
      setService("enabled");
      const key = readTicketKey();
      if (!key || busyRef.current) return;
      busyRef.current = true;
      setBusy("refresh");
      try {
        const restored = await sendTicket({ action: "status", key });
        if (cancelled || generationRef.current !== gen) return;
        if (readTicketKey() !== key) return;
        observeTicket(key, restored);
        pinnedRef.current = { key, requestIdentity: requestIdentityOf(restored) ?? "" };
        setTicketRecord(restored);
        setNotice("restored");
        setFlowError(null);
        setGate(false);
      } catch (error) {
        if (cancelled || generationRef.current !== gen) return;
        const classified = classifyTicketError(error);
        if (readTicketKey() !== key) return;
        if (classified === "missing" && !hasPendingStop(key)) {
          // The key still matches this page and no host stop is pending; drop it so the form starts clean.
          clearTicketKey();
          forgetPendingFor(key);
          pinnedRef.current = null;
          setTicketRecord(null);
          setFlowError(null);
          setNotice(null);
          setGate(false);
        } else {
          // Any retained key that could not be verified (transient error or pending 404)
          // stays closed with stale private data hidden until an explicit retry succeeds.
          setTicketRecord(null);
          setFlowError("restore");
          setGate(true);
        }
      } finally {
        if (!cancelled && generationRef.current === gen) {
          busyRef.current = false;
          setBusy("none");
        }
      }
    };
    void probe();
    return () => {
      cancelled = true;
      generationRef.current += 1;
    };
  }, []);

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
    const clearPrivateFields = () => {
      setValues(EMPTY_VALUES);
      setErrors({});
      setStatus("idle");
      setClearedNotice(false);
      if (nameRef.current) nameRef.current.value = "";
      if (noteRef.current) noteRef.current.value = "";
    };
    const clearPrivateDraft = () => {
      generationRef.current += 1;
      flushSync(() => {
        clearPrivateFields();
      });
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const gen = generationRef.current + 1;
      generationRef.current = gen;
      busyRef.current = false;
      pinnedRef.current = null;
      gateRef.current = true;
      flushSync(() => {
        setBusy("none");
        setFlowError(null);
        setNotice(null);
        setTicketRecord(null);
        clearPrivateFields();
        setGated(true);
      });
      // Reload the latest state for the current tab key before allowing mutations again.
      void restoreCurrentKey(gen);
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

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setClearedNotice(false);
    const nextErrors = validateRequest(values);
    setErrors(nextErrors);
    const firstInvalid = FIELD_ORDER.find((field) => Boolean(nextErrors[field]));

    if (firstInvalid) {
      setStatus("idle");
      if (firstInvalid === "name") nameRef.current?.focus();
      else noteRef.current?.focus();
      return;
    }

    if (service !== "enabled") {
      // Fail closed: without an explicit enabled capability, never fabricate a ticket or receipt.
      setStatus("unavailable");
      return;
    }

    if (busyRef.current || gateRef.current) return;
    const gen = generationRef.current;
    let key: string | null = null;
    busyRef.current = true;
    setBusy("submit");
    setFlowError(null);
    setNotice(null);
    setStatus("idle");

    try {
      // Persist the per-ticket key before sending so an uncertain failure can be retried safely.
      const createdKey = ensureTicketKey();
      key = createdKey;
      if (generationRef.current !== gen || gateRef.current || readTicketKey() !== createdKey) {
        if (generationRef.current === gen) setFlowError("missing");
        return;
      }
      const created = await sendTicket({
        action: "create",
        key: createdKey,
        topic: fruit,
        name: values.name.trim(),
        note: values.note.trim(),
      });
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== createdKey) {
        setFlowError("missing");
        return;
      }
      // Pin the currently visible ticket to the key that created it.
      pinnedRef.current = { key: createdKey, requestIdentity: requestIdentityOf(created) ?? "" };
      observeTicket(createdKey, created);
      // The server now holds the ticket; drop the private draft text from page memory.
      setTicketRecord(created);
      setValues(EMPTY_VALUES);
      setErrors({});
    } catch (error) {
      if (generationRef.current !== gen) return;
      if (key !== null && readTicketKey() !== key) {
        setFlowError("missing");
        return;
      }
      const classified = classifyTicketError(error);
      setFlowError(classified);
      if (classified === "network" || classified === "limited" || classified === "generic") {
        setStatus("idle");
      }
    } finally {
      if (generationRef.current === gen) {
        busyRef.current = false;
        setBusy("none");
      }
    }
  };

  const handleRefresh = async () => {
    if (busyRef.current) return;
    if (gateRef.current) {
      await restoreCurrentKey(generationRef.current);
      return;
    }
    const pinned = pinnedRef.current;
    const key = readTicketKey();
    if (!pinned || !ticketRecord || key !== pinned.key || requestIdentityOf(ticketRecord) !== pinned.requestIdentity) {
      setFlowError("missing");
      return;
    }
    const gen = generationRef.current;
    const expectedId = pinned.requestIdentity;
    busyRef.current = true;
    setBusy("refresh");
    setFlowError(null);
    setNotice(null);
    try {
      const updated = await sendTicket({ action: "status", key });
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("conflict");
        return;
      }
      if (
        requestIdentityOf(updated) !== expectedId ||
        pinnedRef.current?.key !== key ||
        pinnedRef.current?.requestIdentity !== expectedId
      ) {
        setFlowError("conflict");
        return;
      }
      observeTicket(key, updated);
      setTicketRecord(updated);
      setNotice("refreshed");
    } catch (error) {
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("conflict");
        return;
      }
      const classified = classifyTicketError(error);
      const pendingThisRequest =
        hasPendingStop(key, expectedId) ||
        hasPendingStop(key) ||
        (ticketRecord !== null && isTicketHostStopPending(ticketRecord)) ||
        (ticketRecord !== null &&
          (ticketRecord.hostState === "stopping" || ticketRecord.hostState === "failed"));
      if (classified === "missing" && !pendingThisRequest) {
        clearTicketKey();
        forgetPendingFor(key);
        pinnedRef.current = null;
        setTicketRecord(null);
        setFlowError("missing");
      } else if (pendingThisRequest) {
        // Keep the key and stop evidence, but mask stale ticket data until an explicit retry succeeds.
        setTicketRecord(null);
        setGate(true);
        setFlowError("refresh");
      } else {
        setFlowError("refresh");
      }
    } finally {
      if (generationRef.current === gen) {
        busyRef.current = false;
        setBusy("none");
      }
    }
  };

  const handleCancel = async () => {
    if (busyRef.current || gateRef.current) return;
    const pinned = pinnedRef.current;
    const key = readTicketKey();
    if (!pinned || !ticketRecord || key !== pinned.key || requestIdentityOf(ticketRecord) !== pinned.requestIdentity) {
      setFlowError("missing");
      return;
    }
    const gen = generationRef.current;
    const expectedId = pinned.requestIdentity;
    busyRef.current = true;
    setBusy("cancel");
    setFlowError(null);
    setNotice(null);
    try {
      const updated = await sendTicket({ action: "cancel", key });
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("conflict");
        return;
      }
      if (
        requestIdentityOf(updated) !== expectedId ||
        pinnedRef.current?.key !== key ||
        pinnedRef.current?.requestIdentity !== expectedId
      ) {
        setFlowError("conflict");
        return;
      }
      observeTicket(key, updated);
      setTicketRecord(updated);
      setNotice("cancelled");
    } catch (error) {
      if (generationRef.current !== gen) return;
      if (readTicketKey() !== key) {
        setFlowError("conflict");
        return;
      }
      const classified = classifyTicketError(error);
      const pendingThisRequest =
        hasPendingStop(key, expectedId) ||
        hasPendingStop(key) ||
        (ticketRecord !== null && isTicketHostStopPending(ticketRecord)) ||
        (ticketRecord !== null &&
          (ticketRecord.hostState === "stopping" || ticketRecord.hostState === "failed"));
      if (classified === "missing" && !pendingThisRequest) {
        clearTicketKey();
        forgetPendingFor(key);
        pinnedRef.current = null;
        setTicketRecord(null);
        setFlowError("missing");
      } else if (pendingThisRequest) {
        // Keep the key and stop evidence, but mask stale ticket data until an explicit retry succeeds.
        setTicketRecord(null);
        setGate(true);
        setFlowError(classified === "conflict" ? "conflict" : "cancel");
      } else if (classified === "conflict") {
        setFlowError("conflict");
      } else {
        setFlowError("cancel");
      }
    } finally {
      if (generationRef.current === gen) {
        busyRef.current = false;
        setBusy("none");
      }
    }
  };

  const handleNewRequest = () => {
    if (busyRef.current || gateRef.current) return;
    if (!ticketRecord || !TERMINAL_STATES.includes(ticketRecord.state)) return;
    if (isTicketHostStopPending(ticketRecord)) return;
    if (ticketRecord.hostState === "stopping" || ticketRecord.hostState === "failed") return;
    const pinned = pinnedRef.current;
    if (!pinned || readTicketKey() !== pinned.key || requestIdentityOf(ticketRecord) !== pinned.requestIdentity) {
      setFlowError("missing");
      return;
    }
    if (hasPendingStop(pinned.key, pinned.requestIdentity)) return;
    generationRef.current += 1;
    clearTicketKey();
    forgetPendingFor(pinned.key);
    pendingStopRef.current = null;
    pinnedRef.current = null;
    setTicketRecord(null);
    setNotice(null);
    setFlowError(null);
    setValues(EMPTY_VALUES);
    setErrors({});
    setStatus("idle");
    setClearedNotice(false);
  };

  const handleRetryReload = () => {
    if (busyRef.current || !gateRef.current) return;
    void restoreCurrentKey(generationRef.current);
  };

  const info = SUPPORT_INFO[lang];

  return (
    <div data-testid="customer-support-portal" className="rete-public rp-support-portal" data-theme={theme}>
      <header className="rp-header">
        <div className="rp-header-inner">
          <a className="rp-brand" href="./" aria-label={copy.brandHomeLabel} onClick={handleBrandNavigation}>
            <img
              className="rp-brand-icon"
              src={brandIconSrc(
                typeof document !== "undefined" &&
                  document.querySelector('link[rel="icon"]')?.getAttribute("href") === "/support-icon.svg"
                  ? "/support-icon.svg"
                  : "../icon.svg",
              )}
              alt=""
              width={26}
              height={26}
            />
            <span className="rp-brand-name">{BRAND_NAME}</span>
            <span className="rp-brand-suffix">{copy.brandSuffix}</span>
          </a>

          <div className="rp-header-actions">
            <nav className="rp-portal-nav" aria-label={info.navLabel}>
              <a href="#rp-guide">{info.nav.guide}</a>
              <a href="#rp-faq">{info.nav.faq}</a>
              <a href="#rp-download">{info.nav.downloads}</a>
            </nav>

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

            <button
              type="button"
              className="rp-icon-btn"
              data-testid="lang-toggle"
              lang={lang === "ko" ? "en" : "ko"}
              aria-label={`${copy.languageLabel}: ${copy.langNames[lang === "ko" ? "en" : "ko"]}`}
              title={`${copy.languageLabel}: ${copy.langNames[lang === "ko" ? "en" : "ko"]}`}
              onClick={() => setLang(lang === "ko" ? "en" : "ko")}
            >
              <IconLanguage />
            </button>

            <button
              type="button"
              className="rp-icon-btn"
              data-testid="theme-toggle"
              aria-label={`${copy.themeLabel}: ${copy.themeNames[theme === "dark" ? "light" : "dark"]}`}
              title={`${copy.themeLabel}: ${copy.themeNames[theme === "dark" ? "light" : "dark"]}`}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <IconSun /> : <IconMoon />}
            </button>
          </div>
        </div>
      </header>

      <main className="rp-main">
        <section className="rp-hero" aria-labelledby="rp-hero-title">
          <div className="rp-hero-copy">
            <p className="rp-eyebrow">
              <span className="rp-eyebrow-dot" aria-hidden="true" />
              {serviceEnabled ? copy.hero.enabledEyebrow : copy.hero.eyebrow}
            </p>
            <h1 id="rp-hero-title">{copy.hero.title}</h1>
            <p className="rp-hero-lead">{serviceEnabled ? copy.hero.enabledLead : copy.hero.lead}</p>
          </div>

          <aside className="rp-hero-panel" aria-label={info.panel.title}>
            <div className="rp-hero-panel-title">
              <span className="rp-eyebrow-dot" aria-hidden="true" />
              <h2>{info.panel.title}</h2>
            </div>
            <ul className="rp-hero-facts">
              {info.panel.facts.map((fact) => (
                <li key={fact.label}>
                  <span>{fact.label}</span>
                  <strong>{fact.value}</strong>
                </li>
              ))}
            </ul>
            <div className="rp-hero-cta">
              <a className="rp-btn rp-btn-primary" href="#rp-topics">
                <span>{info.panel.primaryCta}</span>
                <IconArrowRight />
              </a>
              <a className="rp-btn rp-btn-secondary" href="#rp-guide">
                <span>{info.panel.secondaryCta}</span>
              </a>
            </div>
          </aside>
        </section>

        <section className="rp-stats" aria-label={info.panel.title}>
          {info.stats.map((stat) => (
            <article key={stat.label} className="rp-stat">
              <strong>{stat.value}</strong>
              <span>{stat.label}</span>
              <p>{stat.detail}</p>
            </article>
          ))}
        </section>

        <section id="rp-guide" className="rp-info-section" aria-labelledby="rp-guide-title">
          <div className="rp-info-head">
            <p className="rp-info-eyebrow">{info.guide.eyebrow}</p>
            <h2 id="rp-guide-title">{info.guide.title}</h2>
            <p>{info.guide.intro}</p>
          </div>
          <ol className="rp-guide-grid">
            {info.guide.steps.map((step) => (
              <li key={step.step} className="rp-guide-card">
                <span className="rp-guide-step" aria-hidden="true">
                  {step.step}
                </span>
                <h3>{step.title}</h3>
                <p>{step.detail}</p>
              </li>
            ))}
          </ol>
          <p className="rp-guide-note" role="note">
            <IconInfo />
            <span>{info.guide.note}</span>
          </p>
        </section>

        <section id="rp-topics" className="rp-section" aria-labelledby="rp-topics-title">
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
                    <span className="rp-fruit-desc">{item.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section id="rp-request" className="rp-panel" aria-labelledby="rp-request-title">
          {service === "disabled" ? (
            <div className="rp-notice" role="note" data-testid="offline-submission-warning">
              <IconInfo />
              <div>
                <strong>{copy.request.unavailableTitle}</strong>
                <p>{copy.request.backendNote}</p>
              </div>
            </div>
          ) : null}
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

            <form
              className="rp-form"
              noValidate
              onSubmit={handleSubmit}
              aria-label={copy.request.formLabel}
              aria-busy={isBusy ? true : undefined}
            >
              {serviceEnabled && ticketRecord ? (
                <div className="rp-ticket-receipt" data-testid="support-ticket-receipt">
                  <div className="rp-form-head">
                    <h3>{copy.request.receipt.title}</h3>
                    <p>{receiptHint}</p>
                  </div>
                  <dl
                    className="rp-ticket-facts"
                    style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "0.35rem 0.9rem" }}
                  >
                    <dt>{copy.request.receipt.stateLabel}</dt>
                    <dd data-testid="support-ticket-state" data-state={ticketRecord.state}>
                      <strong>{receiptStateLabel}</strong>
                    </dd>
                    {hostConnected ? (
                      <>
                        <dt>{copy.request.receipt.hostStateLabel}</dt>
                        <dd data-testid="support-host-state" data-state="connected">
                          <strong>{copy.request.receipt.hostConnected}</strong>
                        </dd>
                      </>
                    ) : null}
                    <dt>{copy.request.receipt.topicLabel}</dt>
                    <dd>{copy.topics.items[ticketRecord.topic as FruitId]?.name ?? ticketRecord.topic}</dd>
                    <dt>{copy.request.receipt.createdLabel}</dt>
                    <dd>
                      <time dateTime={isoOrUndefined(ticketRecord.createdAt)}>
                        {formatMoment(ticketRecord.createdAt, lang)}
                      </time>
                    </dd>
                    <dt>{copy.request.receipt.expiresLabel}</dt>
                    <dd>
                      <time dateTime={isoOrUndefined(ticketRecord.expiresAt)}>
                        {formatMoment(ticketRecord.expiresAt, lang)}
                      </time>
                    </dd>
                  </dl>

                  <div className="rp-ticket-permissions" data-testid="support-ticket-permissions">
                    <h4>{copy.request.receipt.permissionsTitle}</h4>
                    {!hasAllowedPermission ? <p>{copy.request.receipt.noPermissions}</p> : null}
                    <ul style={{ listStyle: "none", padding: 0, margin: "0.4rem 0", display: "grid", gap: "0.3rem" }}>
                      {PERMISSION_ORDER.map((permission) => {
                        const allowed = permissionsAllowed && ticketRecord.permissions[permission] === true;
                        return (
                          <li key={permission} data-testid={`support-permission-${permission}`} data-allowed={allowed}>
                            <span>{copy.request.receipt.permissionNames[permission]}</span>
                            {": "}
                            <strong>{allowed ? (lang === "ko" ? "허용됨" : "Allowed") : copy.request.receipt.permissionOff}</strong>
                          </li>
                        );
                      })}
                    </ul>
                    <p>{copy.request.receipt.noAccessNote}</p>
                  </div>

                  {flowError ? (
                    <div className="rp-notice" role="alert" data-testid="ticket-error">
                      <IconInfo />
                      <div>
                        <p>{copy.request.flowErrors[flowError]}</p>
                      </div>
                    </div>
                  ) : null}

                  <p className="rp-form-status" role="status" aria-live="polite" data-testid="ticket-status-notice">
                    {notice ? copy.request.receipt[notice] : ""}
                  </p>

                  <div className="rp-form-actions">
                    <div className="rp-form-buttons">
                      <button
                        type="button"
                        className="rp-btn rp-btn-primary"
                        data-testid="refresh-ticket-btn"
                        disabled={isBusy}
                        onClick={handleRefresh}
                      >
                        <span>{busy === "refresh" ? copy.request.receipt.refreshing : copy.request.receipt.refresh}</span>
                      </button>
                      {!isTerminal ? (
                        <button
                          type="button"
                          className="rp-btn rp-btn-secondary"
                          data-testid="cancel-ticket-btn"
                          disabled={isBusy}
                          onClick={handleCancel}
                        >
                          <span>{busy === "cancel" ? copy.request.receipt.cancelling : copy.request.receipt.cancel}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="rp-btn rp-btn-secondary"
                          data-testid="new-ticket-btn"
                          disabled={isBusy || hostStopPending}
                          onClick={handleNewRequest}
                        >
                          <span>{copy.request.receipt.newRequest}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <>
              <div className="rp-form-head">
                <h3>{copy.request.title}</h3>
                <p>{serviceEnabled ? copy.request.enabledIntro : copy.request.intro}</p>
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

              {serviceEnabled && flowError ? (
                <div className="rp-notice" role="alert" data-testid="ticket-error">
                  <IconInfo />
                  <div>
                    <p>{copy.request.flowErrors[flowError]}</p>
                  </div>
                </div>
              ) : null}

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
                  <button
                    type="submit"
                    className="rp-btn rp-btn-primary"
                    data-testid="submit-customer-support-btn"
                    disabled={busy === "submit" || gated}
                    aria-busy={busy === "submit" ? true : undefined}
                  >
                    <span>
                      {busy === "submit"
                        ? copy.request.submitting
                        : serviceEnabled && flowError === "network"
                          ? copy.request.retrySubmit
                          : copy.request.submit}
                    </span>
                    <IconArrowRight />
                  </button>
                  <button
                    type="button"
                    className="rp-btn rp-btn-secondary"
                    data-testid="clear-inputs-btn"
                    disabled={busy === "submit"}
                    onClick={clearInputs}
                  >
                    <span>{copy.request.clearInputs}</span>
                  </button>
                  {gated ? (
                    <button
                      type="button"
                      className="rp-btn rp-btn-secondary"
                      data-testid="reload-ticket-btn"
                      disabled={isBusy}
                      onClick={handleRetryReload}
                    >
                      <span>
                        {busy === "refresh" ? copy.request.receipt.refreshing : copy.request.receipt.refresh}
                      </span>
                    </button>
                  ) : null}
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
                </>
              )}
            </form>
          </div>
        </section>

        <section id="rp-faq" className="rp-info-section" aria-labelledby="rp-faq-title">
          <div className="rp-info-head">
            <p className="rp-info-eyebrow">{info.faq.eyebrow}</p>
            <h2 id="rp-faq-title">{info.faq.title}</h2>
            <p>{info.faq.intro}</p>
          </div>
          <div className="rp-faq-list">
            {info.faq.items.map((item) => (
              <details key={item.question} className="rp-faq-item">
                <summary>
                  <span>{item.question}</span>
                </summary>
                <p>{item.answer}</p>
              </details>
            ))}
          </div>
        </section>

        <section
          id="rp-download"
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
            <strong>{copy.footer.rights}</strong> · {serviceEnabled ? copy.footer.privacyEnabled : copy.footer.privacy}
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
