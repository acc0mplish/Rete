import { useId } from "react";
import type { MouseEvent } from "react";
import type { InventoryError, LoginState, LoginViewProps } from "./contracts.ts";
import "./login.css";

declare const __RETE_MANAGEMENT_RECOVERY__: boolean;

const RECOVERY_ENABLED = typeof __RETE_MANAGEMENT_RECOVERY__ !== "undefined"
  && __RETE_MANAGEMENT_RECOVERY__ === true;
const RECOVERY_PATH = "/organization/recovery";
const RECOVERY_RETURN_KEY = "rete.recovery.return";

function rememberRecoveryReturn(event: MouseEvent<HTMLAnchorElement>) {
  if (event.isTrusted !== true) return;
  if (event.defaultPrevented) return;
  // Only a plain primary-button click should arm the return marker;
  // modified clicks and non-primary buttons must not.
  if (event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.currentTarget;
  if (anchor.target !== "" && anchor.target !== "_self") return;
  if (anchor.hasAttribute("download")) return;
  try {
    window.sessionStorage.setItem(RECOVERY_RETURN_KEY, String(Date.now()));
  } catch {
    // Storage may be unavailable or blocked; the link still navigates.
  }
}

type Tone = "neutral" | "info" | "warn" | "danger";
type IconName = "spinner" | "signin" | "users" | "lock" | "alert" | "offline";
type ActionVariant = "primary" | "secondary" | "quiet";

interface ActionSpec {
  readonly label: string;
  readonly variant: ActionVariant;
  readonly testId: string;
  readonly onClick: () => void;
}

interface LoginViewModel {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly tone: Tone;
  readonly icon: IconName;
  readonly actions: readonly ActionSpec[];
  readonly reference: string | null;
  readonly showScopeNote: boolean;
}

interface Handlers {
  readonly onSignIn: () => void;
  readonly onRetry: () => void;
  readonly onContactAdmin: () => void;
}

const ERROR_COPY: Readonly<Record<InventoryError["code"], {
  readonly title: string;
  readonly description: string;
  readonly icon: IconName;
  readonly primary: "sign-in" | "retry" | "contact";
}>> = {
  "invalid-query": {
    title: "로그인 요청을 확인하지 못했습니다",
    description: "요청 정보를 확인하지 못했습니다. 다시 시도해 주세요.",
    icon: "alert",
    primary: "retry",
  },
  "cursor-expired": {
    title: "요청 정보가 만료되었습니다",
    description: "이전 요청 정보를 더 이상 사용할 수 없습니다. 다시 시도해 주세요.",
    icon: "alert",
    primary: "retry",
  },
  unauthenticated: {
    title: "로그인이 필요합니다",
    description: "세션이 만료되었거나 아직 로그인하지 않았습니다. 다시 로그인해 주세요.",
    icon: "lock",
    primary: "sign-in",
  },
  forbidden: {
    title: "접근 권한이 없습니다",
    description: "이 계정에는 요청한 화면을 볼 권한이 없습니다. 조직 관리자에게 권한을 요청해 주세요.",
    icon: "lock",
    primary: "contact",
  },
  "no-membership": {
    title: "소속된 조직이 없습니다",
    description: "이 계정은 아직 어떤 조직에도 소속되어 있지 않습니다. 조직 관리자에게 소속과 권한을 요청해 주세요.",
    icon: "users",
    primary: "contact",
  },
  "not-found": {
    title: "조직 정보를 찾을 수 없습니다",
    description: "요청한 조직 또는 화면을 찾을 수 없습니다. 주소를 확인하거나 다시 시도해 주세요.",
    icon: "alert",
    primary: "retry",
  },
  unavailable: {
    title: "조직 서비스에 연결할 수 없습니다",
    description: "일시적인 연결 문제일 수 있습니다. 잠시 후 다시 시도해 주세요.",
    icon: "offline",
    primary: "retry",
  },
};

function primaryAction(kind: "sign-in" | "retry" | "contact", handlers: Handlers, label?: string): ActionSpec {
  if (kind === "sign-in") {
    return { label: label ?? "조직 계정으로 로그인", variant: "primary", testId: "sign-in", onClick: handlers.onSignIn };
  }
  if (kind === "retry") {
    return { label: label ?? "다시 시도", variant: "primary", testId: "retry", onClick: handlers.onRetry };
  }
  return { label: label ?? "관리자에게 문의", variant: "primary", testId: "contact-admin", onClick: handlers.onContactAdmin };
}

function secondaryActions(primary: "sign-in" | "retry" | "contact", handlers: Handlers): ActionSpec[] {
  if (primary === "contact") {
    return [{ label: "다시 확인", variant: "secondary", testId: "retry", onClick: handlers.onRetry }];
  }
  return [{ label: "관리자에게 문의", variant: "quiet", testId: "contact-admin", onClick: handlers.onContactAdmin }];
}

function errorView(error: InventoryError, handlers: Handlers): LoginViewModel {
  const copy = ERROR_COPY[error.code];
  return {
    key: `error-${error.code}`,
    title: copy.title,
    description: copy.description,
    tone: "danger",
    icon: copy.icon,
    actions: error.status === 403 && error.code === "no-membership"
      ? [primaryAction("contact", handlers)]
      : [primaryAction(copy.primary, handlers), ...secondaryActions(copy.primary, handlers)],
    reference: `문의 참고 코드: ${error.status} · ${error.code}`,
    showScopeNote: false,
  };
}

function describeState(state: LoginState, handlers: Handlers): LoginViewModel {
  switch (state.kind) {
    case "checking":
      return {
        key: "checking",
        title: "세션을 확인하는 중입니다",
        description: "조직 콘솔을 이용할 수 있는 세션인지 확인하고 있습니다. 잠시만 기다려 주세요.",
        tone: "neutral",
        icon: "spinner",
        actions: [],
        reference: null,
        showScopeNote: false,
      };
    case "signed-out":
      return {
        key: "signed-out",
        title: "조직 콘솔에 로그인",
        description: "조직 계정으로 로그인해 소속 사업장의 Rete 설치본과 보고 상태를 확인하세요.",
        tone: "info",
        icon: "signin",
        actions: [
          primaryAction("sign-in", handlers),
          { label: "관리자에게 문의", variant: "quiet", testId: "contact-admin", onClick: handlers.onContactAdmin },
        ],
        reference: null,
        showScopeNote: true,
      };
    case "no-membership":
      return {
        key: "no-membership",
        title: "소속된 조직이 없습니다",
        description: "이 계정은 아직 어떤 조직에도 소속되어 있지 않습니다. 조직 관리자에게 소속과 권한을 요청해 주세요.",
        tone: "info",
        icon: "users",
        actions: [primaryAction("contact", handlers)],
        reference: null,
        showScopeNote: false,
      };
    case "forbidden":
      return {
        key: "forbidden",
        title: "접근 권한이 없습니다",
        description: "이 계정에는 조직 콘솔을 이용할 권한이 없습니다. 조직 관리자에게 필요한 권한을 요청해 주세요.",
        tone: "warn",
        icon: "lock",
        actions: [primaryAction("contact", handlers), ...secondaryActions("contact", handlers)],
        reference: null,
        showScopeNote: false,
      };
    case "error":
      return errorView(state.error, handlers);
  }
}

function StateIcon({ name }: { readonly name: IconName }) {
  const common = {
    viewBox: "0 0 24 24",
    width: 22,
    height: 22,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: "false" as const,
  };
  switch (name) {
    case "spinner":
      return (
        <svg {...common} className="rete-login__spinner">
          <circle cx="12" cy="12" r="9" opacity="0.22" />
          <path d="M12 3a9 9 0 0 1 9 9" />
        </svg>
      );
    case "signin":
      return (
        <svg {...common}>
          <path d="M13 4h5a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20h-5" />
          <path d="M4 12h10" />
          <path d="m10.5 8.5 3.5 3.5-3.5 3.5" />
        </svg>
      );
    case "users":
      return (
        <svg {...common}>
          <circle cx="9" cy="8" r="3" />
          <path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5" />
          <path d="M16 5.6a2.8 2.8 0 0 1 0 5.3" />
          <path d="M17 14.6c2 .5 3.2 1.9 3.6 4.4" />
        </svg>
      );
    case "lock":
      return (
        <svg {...common}>
          <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
          <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
          <path d="M12 14.5v2" />
        </svg>
      );
    case "alert":
      return (
        <svg {...common}>
          <path d="M12 4.5 21 19.5H3L12 4.5Z" />
          <path d="M12 10v4" />
          <path d="M12 16.8h.01" />
        </svg>
      );
    case "offline":
      return (
        <svg {...common}>
          <path d="M4 4l16 16" />
          <path d="M8.5 13.5a5 5 0 0 1 5-3.6c.8 0 1.6.2 2.3.5" />
          <path d="M5.5 10a10 10 0 0 1 4-2.3" />
          <path d="M14.5 8.4A10 10 0 0 1 18.5 10" />
          <circle cx="12" cy="18" r="1" />
        </svg>
      );
  }
}

function BrandMark() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="6.5" cy="12" r="2.25" />
      <circle cx="17.5" cy="6.5" r="2.25" />
      <circle cx="17.5" cy="17.5" r="2.25" />
      <path d="M8.6 11l6.8-3.5M8.6 13l6.8 3.5" />
    </svg>
  );
}

export function LoginView({ state, onSignIn, onRetry, onContactAdmin }: LoginViewProps) {
  const titleId = useId();
  const descId = useId();
  const view = describeState(state, { onSignIn, onRetry, onContactAdmin });
  const isChecking = state.kind === "checking";
  const isAlert = state.kind === "error";

  return (
    <section
      className="rete-login"
      data-testid="login-view"
      data-state={view.key}
      aria-labelledby={titleId}
      aria-describedby={descId}
    >
      <div className="rete-login__panel">
        <header className="rete-login__brand">
          <span className="rete-login__mark" aria-hidden="true">
            <BrandMark />
          </span>
          <span className="rete-login__wordmark">Rete</span>
          <span className="rete-login__tag">조직 콘솔</span>
        </header>

        <div
          key={view.key}
          className={`rete-login__body rete-login__body--${view.tone}`}
          role={isAlert ? "alert" : isChecking ? "status" : undefined}
          aria-live={isChecking ? "polite" : undefined}
        >
          <span className={`rete-login__icon rete-login__icon--${view.tone}`} aria-hidden="true">
            <StateIcon name={view.icon} />
          </span>
          <h1 id={titleId} className="rete-login__title">{view.title}</h1>
          <p id={descId} className="rete-login__desc">{view.description}</p>
          {view.reference !== null && <p className="rete-login__ref">{view.reference}</p>}
          {view.actions.length > 0 && (
            <div className="rete-login__actions">
              {view.actions.map(action => (
                <button
                  key={action.testId}
                  type="button"
                  className={`rete-login__button rete-login__button--${action.variant}`}
                  data-testid={action.testId}
                  onClick={action.onClick}
                >
                  {action.label}
                </button>
              ))}
              {RECOVERY_ENABLED && state.kind === "signed-out" && (
                <a
                  className="rete-login__button rete-login__button--quiet"
                  data-testid="organization-recovery"
                  href={RECOVERY_PATH}
                  onClick={rememberRecoveryReturn}
                >
                  조직 계정 복구
                </a>
              )}
            </div>
          )}
        </div>

        {view.showScopeNote && (
          <p className="rete-login__note">
            로그인 후에는 소속 조직의 접근 범위 안에서만 설치본과 조직 정보를 확인할 수 있습니다.
          </p>
        )}

        <footer className="rete-login__foot">
          <span>Rete 조직 콘솔</span>
          <span aria-hidden="true">·</span>
          <span>계정과 권한 문의는 조직 관리자에게</span>
        </footer>
      </div>
    </section>
  );
}
