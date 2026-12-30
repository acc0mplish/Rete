import { useEffect, useId, useRef } from "react";
import "./appLockScreen.css";

type AppLockScreenProps = {
  lang: "ko" | "en";
  blocked: boolean;
  pending: boolean;
  onUnlock: () => void;
  onRecover: () => void;
};

const copy = {
  ko: {
    title: "앱 잠김",
    locked: "계속하려면 본인 확인을 진행하세요.",
    blocked: "잠금 정책을 확인할 수 없습니다. 관리자에게 문의하세요.",
    pending: "본인 확인 중입니다. 복구를 선택하면 본인 확인이 취소됩니다.",
    shortcut: "이 창에서 Ctrl+Shift+L을 누르면 화면이 즉시 숨겨집니다. 다시 열려면 본인 확인이 필요합니다.",
    unlock: "본인 확인",
    recover: "복구",
    status: {
      locked: "잠김",
      pending: "인증 대기",
      blocked: "정책 차단",
    },
  },
  en: {
    title: "App locked",
    locked: "Verify your identity to continue.",
    blocked: "The lock policy could not be verified. Contact your administrator.",
    pending: "Verification in progress. Choose Recovery to cancel verification.",
    shortcut: "Press Ctrl+Shift+L in this window to hide the screen immediately. Verify your identity again to reopen it.",
    unlock: "Verify identity",
    recover: "Recovery",
    status: {
      locked: "Locked",
      pending: "Verification pending",
      blocked: "Policy blocked",
    },
  },
};

const redesignEnabled = import.meta.env?.VITE_RETE_REDESIGN === "1";

export function AppLockScreen({
  lang,
  blocked,
  pending,
  onUnlock,
  onRecover,
}: AppLockScreenProps) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const messages = copy[lang];
  const lockState = blocked ? "blocked" : pending ? "pending" : "locked";

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  return (
    <section
      className={redesignEnabled ? "app-lock-screen app-lock-screen--redesign" : "app-lock-screen"}
      data-testid="app-lock-screen"
      aria-labelledby={titleId}
      lang={lang}
    >
      {redesignEnabled && (
        <>
          <svg
            aria-hidden="true"
            className="lock-art"
            data-state={lockState}
            viewBox="0 0 160 152"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <circle
              className="lock-orbit"
              cx="80"
              cy="76"
              r="62"
              stroke="#f5c84b"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeDasharray="3 9"
              opacity="0.55"
            />
            <g stroke="#f5c84b" strokeWidth="1.5" strokeLinecap="round" opacity="0.7">
              <path d="M80 3V9" />
              <path d="M80 143V149" />
              <path d="M3 76H9" />
              <path d="M151 76H157" />
            </g>
            <path
              className="lock-shackle"
              d="M58 78V51a22 22 0 0 1 44 0V78"
              stroke="#aeb8c4"
              strokeWidth="10"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <rect x="40" y="70" width="80" height="68" rx="14" fill="#f5c84b" />
            <path
              d="M54 71.25H106a13.25 13.25 0 0 1 13.25 13.25"
              stroke="#fff3bf"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.75"
              transform="translate(0 1.5)"
            />
            <path
              d="M119.25 110.5V124A13.25 13.25 0 0 1 106 137.25H54A13.25 13.25 0 0 1 40.75 124V110.5"
              stroke="#b8860b"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.35"
            />
            <rect x="52" y="78" width="56" height="5" rx="2.5" fill="#fffbe6" opacity="0.35" />
            <rect
              x="41.5"
              y="71.5"
              width="77"
              height="65"
              rx="12.5"
              stroke="#fff6cf"
              strokeWidth="1"
              opacity="0.3"
            />
            <circle cx="80" cy="98" r="8.5" fill="#1a1405" />
            <path
              d="M77 103.5L74.5 118c-.4 2.2 1.3 4 3.5 4h4c2.2 0 3.9-1.8 3.5-4L83 103.5Z"
              fill="#1a1405"
            />
          </svg>
          <p className="app-lock-screen__state" data-lock-state={lockState}>
            {messages.status[lockState]}
          </p>
        </>
      )}
      <h1 id={titleId} ref={titleRef} tabIndex={-1}>{messages.title}</h1>
      <p role="status">
        {blocked ? messages.blocked : pending ? messages.pending : messages.locked}
      </p>
      {!blocked && <p>{messages.shortcut}</p>}
      <div>
        <button
          type="button"
          data-testid="app-lock-unlock"
          disabled={blocked || pending}
          onClick={onUnlock}
        >
          {messages.unlock}
        </button>
        <button
          type="button"
          data-testid="app-lock-recover"
          disabled={blocked}
          onClick={onRecover}
        >
          {messages.recover}
        </button>
      </div>
    </section>
  );
}
