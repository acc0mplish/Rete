// Organization accounts web (RETE_WEB_ORG_ACCOUNTS): login form, signed-in accounts bar, and session requests.
// Enabled only in the HTTPS web console; keep the existing flow when personal edition probing /organization/session gets 404.
// The token only passes through memory and the JSON request body; never persisted, printed, or written to a URL.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { getLang } from "../lib/i18n";
import { isViewerRevision } from "../lib/viewerRevision";

export type OrganizationUser = { id: string; label: string; revision: string };

export type OrganizationSessionResult =
  | { kind: "personal" }
  | { kind: "signedOut" }
  | { kind: "signedIn"; user: OrganizationUser };

type OrganizationLoginOutcome =
  | { ok: true; user: OrganizationUser }
  | { ok: false; reason: "invalid" | "failed" };

const SESSION_PATH = "/organization/session";
const LOGIN_PATH = "/organization/login";
const LOGOUT_PATH = "/organization/logout";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_CHARS = 65_536;
const MAX_ID_CHARS = 256;
const MAX_LABEL_CHARS = 512;
const MAX_TOKEN_CHARS = 256;
const INVALID_JSON = Symbol("invalid-json");

type JsonResponse = { status: number; ok: boolean; data: unknown };

async function requestJson(path: string, method: "GET" | "POST", body?: unknown): Promise<JsonResponse> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      mode: "same-origin",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    let data: unknown = INVALID_JSON;
    if (response.ok) {
      const text = await response.text();
      if (text.length <= MAX_RESPONSE_CHARS) {
        try {
          data = text.trim() === "" ? null : JSON.parse(text);
        } catch {
          data = INVALID_JSON;
        }
      }
    }
    return { status: response.status, ok: response.ok, data };
  } finally {
    window.clearTimeout(timer);
  }
}

function parseUser(raw: unknown): OrganizationUser | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || typeof value.label !== "string" || typeof value.revision !== "string") {
    return undefined;
  }
  if (value.id.length === 0 || value.id.length > MAX_ID_CHARS) return undefined;
  if (value.label.length > MAX_LABEL_CHARS) return undefined;
  if (!isViewerRevision(value.revision)) return undefined;
  return { id: value.id, label: value.label, revision: value.revision };
}

function parseSessionBody(data: unknown): OrganizationUser | null | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(data, "user")) return undefined;
  return parseUser((data as Record<string, unknown>).user);
}

/** Probe current session; 404 means this is a personal edition deployment without an org account. Other errors are thrown, UI provides retry. */
export async function fetchOrganizationSession(): Promise<OrganizationSessionResult> {
  const response = await requestJson(SESSION_PATH, "GET");
  if (response.status === 404) return { kind: "personal" };
  if (!response.ok) throw new Error("organization session unavailable");
  const user = parseSessionBody(response.data);
  if (user === undefined) throw new Error("invalid organization session response");
  return user === null ? { kind: "signedOut" } : { kind: "signedIn", user };
}

async function loginOrganization(id: string, token: string): Promise<OrganizationLoginOutcome> {
  try {
    const response = await requestJson(LOGIN_PATH, "POST", { id, token });
    if (response.status === 401 || response.status === 403) return { ok: false, reason: "invalid" };
    if (!response.ok) return { ok: false, reason: "failed" };
    const user = parseSessionBody(response.data);
    if (user === undefined || user === null) return { ok: false, reason: "failed" };
    return { ok: true, user };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

export async function logoutOrganization(): Promise<void> {
  const response = await requestJson(LOGOUT_PATH, "POST", {});
  // Treat an expired session as signed out, then reload the whole page back to the login screen
  if (response.ok || response.status === 401 || response.status === 403 || response.status === 404) return;
  throw new Error("organization logout failed");
}

export type OrganizationStrings = {
  loading: string;
  probeError: string;
  retry: string;
  signInTitle: string;
  signInHint: string;
  userId: string;
  token: string;
  logIn: string;
  signingIn: string;
  required: string;
  invalid: string;
  loginFailed: string;
  logout: string;
  switchAccount: string;
  logoutFailed: string;
  accountRegion: string;
};

export function organizationStrings(): OrganizationStrings {
  if (getLang() === "ko") {
    return {
      loading: "세션을 확인하는 중…",
      probeError: "세션을 확인하지 못했습니다.",
      retry: "다시 시도",
      signInTitle: "조직 계정으로 로그인",
      signInHint: "조직 관리자가 발급한 계정 ID와 토큰을 입력하세요.",
      userId: "계정 ID",
      token: "토큰",
      logIn: "로그인",
      signingIn: "로그인 중…",
      required: "계정 ID와 토큰을 모두 입력하세요.",
      invalid: "계정 ID 또는 토큰이 올바르지 않습니다.",
      loginFailed: "로그인하지 못했습니다. 잠시 후 다시 시도하세요.",
      logout: "로그아웃",
      switchAccount: "계정 전환",
      logoutFailed: "로그아웃하지 못했습니다. 다시 시도하세요.",
      accountRegion: "조직 계정",
    };
  }
  return {
    loading: "Checking your session…",
    probeError: "Could not check your session.",
    retry: "Retry",
    signInTitle: "Sign in with your organization account",
    signInHint: "Enter the account ID and token issued by your organization administrator.",
    userId: "Account ID",
    token: "Token",
    logIn: "Log in",
    signingIn: "Signing in…",
    required: "Enter both the account ID and the token.",
    invalid: "The account ID or token is incorrect.",
    loginFailed: "Could not sign in. Try again in a moment.",
    logout: "Log out",
    switchAccount: "Switch account",
    logoutFailed: "Could not log out. Try again.",
    accountRegion: "Organization account",
  };
}

export function OrganizationLogin({ onSignedIn }: { onSignedIn: (user: OrganizationUser) => void }) {
  const text = organizationStrings();
  const [id, setId] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"required" | "invalid" | "failed" | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const accountId = id.trim();
    const secret = token.trim();
    // Clear the form immediately on submit so the token does not linger in the input
    setId("");
    setToken("");
    setError(null);
    if (accountId.length === 0 || secret.length === 0) {
      setError("required");
      return;
    }
    setBusy(true);
    const outcome = await loginOrganization(accountId, secret);
    if (!mounted.current) return;
    if (outcome.ok) {
      onSignedIn(outcome.user);
      return;
    }
    setBusy(false);
    setError(outcome.reason);
  };

  const message = error === "required"
    ? text.required
    : error === "invalid"
      ? text.invalid
      : error === "failed"
        ? text.loginFailed
        : null;
  const markInvalid = error === "required" || error === "invalid";

  return (
    <main className="org-screen">
      <section className="org-card" aria-labelledby="org-login-title">
        <h1 id="org-login-title">{text.signInTitle}</h1>
        <p className="org-hint">{text.signInHint}</p>
        <form className="org-form" onSubmit={submit} autoComplete="off" noValidate aria-busy={busy}>
          <div className="org-field">
            <label htmlFor="org-login-id">{text.userId}</label>
            <input
              id="org-login-id"
              data-testid="org-user-id"
              type="text"
              value={id}
              onChange={(e) => setId(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={MAX_ID_CHARS}
              disabled={busy}
              required
              autoFocus
              aria-invalid={markInvalid ? true : undefined}
              aria-describedby={message !== null ? "org-login-error" : undefined}
            />
          </div>
          <div className="org-field">
            <label htmlFor="org-login-token">{text.token}</label>
            <input
              id="org-login-token"
              data-testid="org-user-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={MAX_TOKEN_CHARS}
              disabled={busy}
              required
              aria-invalid={markInvalid ? true : undefined}
              aria-describedby={message !== null ? "org-login-error" : undefined}
            />
          </div>
          {message !== null && <p className="org-error" id="org-login-error" role="alert">{message}</p>}
          <button
            type="submit"
            className="org-button org-primary"
            data-testid="org-log-in"
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? text.signingIn : text.logIn}
          </button>
        </form>
      </section>
    </main>
  );
}

export function OrganizationBar({ user, busy, error, onLogout, onSwitch }: {
  user: OrganizationUser;
  busy: boolean;
  error: boolean;
  onLogout: () => void;
  onSwitch: () => void;
}) {
  const text = organizationStrings();
  const name = user.label.length > 0 ? user.label : user.id;
  return (
    <div className="org-bar" role="region" aria-label={text.accountRegion}>
      <span className="org-bar__account" data-testid="org-account" title={user.id}>{name}</span>
      <button
        type="button"
        className="org-bar__button"
        data-testid="org-log-out"
        onClick={onLogout}
        disabled={busy}
      >
        {text.logout}
      </button>
      <button
        type="button"
        className="org-bar__button"
        data-testid="org-switch"
        onClick={onSwitch}
        disabled={busy}
      >
        {text.switchAccount}
      </button>
      {error && <span className="org-bar__error" role="alert">{text.logoutFailed}</span>}
    </div>
  );
}
