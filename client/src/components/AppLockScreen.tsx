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
        <p className="app-lock-screen__state" data-lock-state={lockState}>
          {messages.status[lockState]}
        </p>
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
