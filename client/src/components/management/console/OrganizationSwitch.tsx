import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { postLogout } from "../../../../management/inventory.ts";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./organizationSwitch.css";

type DirectoryChoice = {
  readonly id: string;
  readonly label: string;
  readonly origin: string;
};

type ListState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly items: DirectoryChoice[] }
  | { readonly kind: "unavailable" }
  | { readonly kind: "none" }
  | { readonly kind: "error" };

type LockPhase = "idle" | "locking" | "failed";

const DEFAULT_IDLE_MINUTES = 15;
const MAX_TIMER_MS = 2_147_483_647;
const CONSOLE_ORIGIN_PATTERN = /^https:\/\/console\.localhost:([1-9]\d{0,4})$/;
const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");
const ACTIVITY_EVENTS: readonly string[] = [
  "pointerdown",
  "pointermove",
  "mousedown",
  "mousemove",
  "keydown",
  "wheel",
  "touchstart",
  "scroll",
];

const logoutInFlight = new Map<string, Promise<boolean>>();
const claimedLogoutNavigations = new Set<string>();
const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function isMissingEndpoint(error: unknown): boolean {
  if (!(error instanceof ConsoleError)) return false;
  if (error.status === 404 || error.status === 405 || error.status === 501) {
    return true;
  }
  const code = error.code.toLowerCase();
  return (
    code === "unknown-action" ||
    code === "not-found" ||
    code === "not-implemented" ||
    code === "unsupported-action" ||
    code === "method-not-allowed"
  );
}

function canonicalConsoleOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    return null;
  }
  const match = CONSOLE_ORIGIN_PATTERN.exec(value);
  if (match === null) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "console.localhost") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname !== "/") return null;

  if (typeof window !== "undefined") {
    try {
      const current = new URL(window.location.origin).origin;
      if (parsed.origin === current) return null;
    } catch {
      // Keep a verified canonical destination when the current origin is unparseable.
    }
  }
  return value;
}

function parseDirectoryChoices(
  value: unknown,
  currentOrganizationId: string,
): DirectoryChoice[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;

  const seenIds = new Set<string>();
  const seenOrigins = new Set<string>();
  const choices: DirectoryChoice[] = [];

  for (const raw of value.items) {
    if (!isRecord(raw)) continue;
    if (
      typeof raw.id !== "string" ||
      raw.id.length === 0 ||
      raw.id.length > 256 ||
      raw.id === currentOrganizationId
    ) {
      continue;
    }
    if (typeof raw.label !== "string") continue;
    const label = raw.label.trim();
    if (label.length === 0 || label.length > 512) continue;

    const origin = canonicalConsoleOrigin(raw.origin);
    if (origin === null) continue;
    if (seenIds.has(raw.id) || seenOrigins.has(origin)) continue;

    seenIds.add(raw.id);
    seenOrigins.add(origin);
    choices.push({ id: raw.id, label, origin });
  }

  return choices;
}

function revalidateDestination(
  value: unknown,
  selected: DirectoryChoice,
): string | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.label !== "string" ||
    typeof value.origin !== "string"
  ) {
    return null;
  }
  if (value.id !== selected.id) return null;

  const origin = canonicalConsoleOrigin(value.origin);
  if (origin === null || origin !== selected.origin) return null;
  return origin;
}

function requestServerLogout(sessionRevision: string): Promise<boolean> {
  if (typeof sessionRevision !== "string" || sessionRevision.length === 0) {
    return Promise.resolve(false);
  }

  const existing = logoutInFlight.get(sessionRevision);
  if (existing !== undefined) return existing;

  const task = (async () => {
    try {
      return (await postLogout(sessionRevision)) === true;
    } catch {
      return false;
    }
  })();
  logoutInFlight.set(sessionRevision, task);
  void task.then(() => {
    if (logoutInFlight.get(sessionRevision) === task) {
      logoutInFlight.delete(sessionRevision);
    }
  });
  return task;
}

function claimLogoutNavigation(sessionRevision: string): boolean {
  if (claimedLogoutNavigations.has(sessionRevision)) return false;
  claimedLogoutNavigations.add(sessionRevision);
  queueMicrotask(() => {
    claimedLogoutNavigations.delete(sessionRevision);
  });
  return true;
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute("hidden") &&
      element.getAttribute("aria-hidden") !== "true",
  );
}

function trapTabKey(event: KeyboardEvent, container: HTMLElement): void {
  const focusables = getFocusableElements(container);
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
    container.focus();
    return;
  }

  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

function listReason(state: ListState, ko: boolean): string {
  switch (state.kind) {
    case "loading":
      return ko ? "조직 확인 중…" : "Checking organizations…";
    case "unavailable":
      return ko
        ? "조직 전환을 사용할 수 없습니다."
        : "Organization switching is unavailable.";
    case "none":
      return ko
        ? "전환할 수 있는 다른 조직이 없습니다."
        : "No other organizations available.";
    case "error":
      return ko
        ? "조직 목록을 불러오지 못했습니다."
        : "Could not load organizations.";
    case "ready":
      return "";
  }
}

export type OrganizationSwitchProps = {
  readonly sessionRevision: string;
  readonly organization: {
    readonly id: string;
    readonly label: string;
  };
  readonly ko: boolean;
  readonly onRefresh: () => void;
  readonly onSwitchingChange?: (switching: boolean) => void;
};

export function OrganizationSwitch({
  sessionRevision,
  organization,
  ko,
  onRefresh,
  onSwitchingChange,
}: OrganizationSwitchProps) {
  const api = useConsoleApi();
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const baseId = useId();
  const popoverId = `${baseId}-popover`;
  const titleId = `${baseId}-title`;
  const confirmNoteId = `${baseId}-confirm-note`;
  const radioName = `${baseId}-destination`;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const selectControllerRef = useRef<AbortController | null>(null);
  const onRefreshRef = useRef(onRefresh);
  const onSwitchingChangeRef = useRef(onSwitchingChange);
  onRefreshRef.current = onRefresh;
  onSwitchingChangeRef.current = onSwitchingChange;

  useEffect(() => {
    onSwitchingChangeRef.current?.(switching);
  }, [switching]);

  useEffect(() => () => {
    onSwitchingChangeRef.current?.(false);
  }, []);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    busyRef.current = false;
    setList({ kind: "loading" });
    setOpen(false);
    setSelectedId(null);
    setSwitching(false);
    setSwitchError(null);
    selectControllerRef.current?.abort();
    selectControllerRef.current = null;

    const controller = new AbortController();
    void (async () => {
      try {
        const raw = await api<unknown>("directory.list", {}, controller.signal);
        if (controller.signal.aborted || generationRef.current !== generation) {
          return;
        }
        const parsed = parseDirectoryChoices(raw, organization.id);
        if (parsed === null) {
          setList({ kind: "error" });
        } else if (parsed.length === 0) {
          setList({ kind: "none" });
        } else {
          setList({ kind: "ready", items: parsed });
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          generationRef.current !== generation ||
          isAbortError(error)
        ) {
          return;
        }
        setList({ kind: isMissingEndpoint(error) ? "unavailable" : "error" });
      }
    })();

    return () => {
      // Session change or unmount invalidates every in-flight switch, including
      // one awaiting server logout, so stale work can never navigate or set state.
      generationRef.current += 1;
      controller.abort();
      selectControllerRef.current?.abort();
      selectControllerRef.current = null;
    };
  }, [api, organization.id, sessionRevision]);

  const closePopover = useCallback((restoreFocus: boolean) => {
    if (busyRef.current) return;
    setOpen(false);
    setSelectedId(null);
    setSwitchError(null);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const popover = popoverRef.current;
    if (popover === null) return;
    const focusables = getFocusableElements(popover);
    const firstChoice =
      focusables.find((element) => element.getAttribute("type") === "radio") ??
      focusables[0];
    firstChoice?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (busyRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        return;
      }
      if (event.key !== "Tab") return;
      const popover = popoverRef.current;
      if (popover !== null) trapTabKey(event, popover);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (busyRef.current) return;
      const root = rootRef.current;
      if (
        root !== null &&
        event.target instanceof Node &&
        root.contains(event.target)
      ) {
        return;
      }
      closePopover(false);
    };

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [closePopover, open]);

  useEffect(() => {
    if (!switching) return;
    const focusDialog = () => {
      const popover = popoverRef.current;
      if (popover === null || !busyRef.current) return;
      const active = document.activeElement;
      if (active instanceof Node && popover.contains(active)) return;
      popover.focus({ preventScroll: true });
    };
    // The confirm button becomes disabled while busy, so move focus off it
    // and onto the dialog itself (which stays focusable via tabIndex={-1}).
    popoverRef.current?.focus({ preventScroll: true });
    const onFocusIn = (event: FocusEvent) => {
      const popover = popoverRef.current;
      if (popover === null || !busyRef.current) return;
      if (event.target instanceof Node && popover.contains(event.target)) return;
      popover.focus({ preventScroll: true });
    };
    const onFocusOut = () => {
      queueMicrotask(focusDialog);
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
    };
  }, [switching]);

  const togglePopover = () => {
    if (busyRef.current || list.kind !== "ready") return;
    if (open) {
      closePopover(false);
      return;
    }
    setSwitchError(null);
    setSelectedId(null);
    setOpen(true);
  };

  const handleSwitch = async () => {
    if (busyRef.current || list.kind !== "ready") return;
    const selected = list.items.find((item) => item.id === selectedId);
    if (selected === undefined) return;

    const verifiedSelectedOrigin = canonicalConsoleOrigin(selected.origin);
    if (
      verifiedSelectedOrigin === null ||
      verifiedSelectedOrigin !== selected.origin
    ) {
      setSwitchError(
        ko
          ? "선택한 조직의 주소를 확인하지 못했습니다. 다시 시도해 주세요."
          : "Could not verify the selected organization's address. Please try again.",
      );
      onRefreshRef.current();
      return;
    }

    const generation = generationRef.current;
    const revision = sessionRevision;
    busyRef.current = true;
    setSwitching(true);
    onSwitchingChangeRef.current?.(true);
    setSwitchError(null);
    const controller = new AbortController();
    selectControllerRef.current = controller;
    const live = () =>
      generationRef.current === generation && !controller.signal.aborted;

    const fail = (message: string) => {
      if (!live()) return;
      busyRef.current = false;
      setSwitching(false);
      onSwitchingChangeRef.current?.(false);
      setSwitchError(message);
      onRefreshRef.current();
    };

    try {
      let raw: unknown;
      try {
        raw = await api<unknown>(
          "directory.select",
          { id: selected.id },
          controller.signal,
        );
      } catch (error) {
        if (!live() || isAbortError(error)) {
          return;
        }
        fail(
          isMissingEndpoint(error)
            ? ko
              ? "조직 전환을 사용할 수 없습니다. 다시 시도해 주세요."
              : "Organization switching is unavailable. Please try again."
            : ko
              ? "조직 전환에 실패했습니다. 다시 시도해 주세요."
              : "Could not switch organizations. Please try again.",
        );
        return;
      }

      if (!live()) {
        return;
      }
      const destination = revalidateDestination(raw, selected);
      if (destination === null) {
        fail(
          ko
            ? "선택한 조직의 주소를 확인하지 못했습니다. 다시 시도해 주세요."
            : "Could not verify the selected organization's address. Please try again.",
        );
        return;
      }

      const loggedOut = await requestServerLogout(revision);
      // The logout settled after an unmount or session change: never navigate
      // from the stale attempt. In an active, unchanged session this still
      // performs the single verified navigate to the chosen console login.
      if (!live()) return;
      if (!loggedOut) {
        fail(
          ko
            ? "서버에서 로그아웃하지 못했습니다. 다시 시도해 주세요."
            : "Could not sign out on the server. Please try again.",
        );
        return;
      }

      if (claimLogoutNavigation(revision)) {
        window.location.replace(`${destination}/auth/login`);
      }
    } finally {
      if (selectControllerRef.current === controller) {
        selectControllerRef.current = null;
      }
    }
  };

  const choices = list.kind === "ready" ? list.items : [];
  const selected =
    choices.find((item) => item.id === selectedId) ?? null;

  return (
    <div className="rc-org-switch" ref={rootRef}>
      {list.kind === "ready" ? (
        <>
          <button
            ref={triggerRef}
            type="button"
            className="rc-org-switch__trigger"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            aria-label={
              ko
                ? `현재 조직 ${organization.label}, 조직 전환`
                : `Current organization ${organization.label}, switch organization`
            }
            onClick={togglePopover}
            disabled={switching}
          >
            <span className="rc-org-switch__name" title={organization.label}>
              {organization.label}
            </span>
            <svg
              className="rc-org-switch__chevron"
              viewBox="0 0 24 24"
              width="16"
              height="16"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="m6 9 6 6 6-6"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          {open ? (
            <div
              ref={popoverRef}
              id={popoverId}
              className="rc-org-switch__popover"
              role="dialog"
              aria-labelledby={titleId}
              aria-busy={switching}
              tabIndex={-1}
            >
              <div className="rc-org-switch__header">
                <h2 id={titleId} className="rc-org-switch__title">
                  {ko ? "조직 전환" : "Switch organization"}
                </h2>
                <button
                  type="button"
                  className="rc-org-switch__close"
                  onClick={() => closePopover(true)}
                  disabled={switching}
                  aria-label={
                    ko ? "조직 전환 닫기" : "Close organization switcher"
                  }
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path
                      d="M6 6l12 12M18 6 6 18"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              </div>

              <fieldset className="rc-org-switch__choices" disabled={switching}>
                <legend className="rc-org-switch__legend">
                  {ko ? "이동할 조직" : "Destination organization"}
                </legend>
                <div className="rc-org-switch__choice-list">
                  {choices.map((item) => {
                    const checked = selectedId === item.id;
                    return (
                      <label
                        key={item.id}
                        className={
                          checked
                            ? "rc-org-switch__choice rc-org-switch__choice--selected"
                            : "rc-org-switch__choice"
                        }
                      >
                        <input
                          type="radio"
                          name={radioName}
                          value={item.id}
                          checked={checked}
                          onChange={() => setSelectedId(item.id)}
                          disabled={switching}
                        />
                        <span
                          className="rc-org-switch__choice-label"
                          title={item.origin}
                        >
                          {item.label}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              {switchError !== null ? (
                <p className="rc-org-switch__error" role="alert">
                  {switchError}
                </p>
              ) : null}

              <p id={confirmNoteId} className="rc-org-switch__notice">
                {selected !== null
                  ? ko
                    ? `현재 조직(${organization.label})에서 로그아웃한 뒤 ${selected.label} 조직의 로그인 화면으로 이동합니다.`
                    : `You will be signed out of ${organization.label} and sent to sign in at ${selected.label}.`
                  : ko
                    ? "이동할 조직을 선택하세요."
                    : "Choose an organization to switch to."}
              </p>

              <div className="rc-org-switch__footer">
                <button
                  type="button"
                  className="rc-org-switch__confirm"
                  onClick={() => void handleSwitch()}
                  disabled={selected === null || switching}
                  aria-describedby={selected !== null ? confirmNoteId : undefined}
                >
                  {switching
                    ? ko
                      ? "전환 중…"
                      : "Switching…"
                    : ko
                      ? "로그아웃 후 전환"
                      : "Sign out & switch"}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div
          className="rc-org-switch__static"
          title={list.kind === "none" ? listReason(list, ko) : undefined}
        >
          <span className="rc-org-switch__name" title={organization.label}>
            {organization.label}
          </span>
          <span
            className="rc-org-switch__reason"
            role={list.kind === "error" ? "alert" : "status"}
            style={list.kind === "none" ? VISUALLY_HIDDEN : undefined}
            title={list.kind === "none" ? listReason(list, ko) : undefined}
          >
            {listReason(list, ko)}
          </span>
        </div>
      )}
    </div>
  );
}

export type SessionLockProps = {
  readonly sessionRevision: string;
  readonly ko: boolean;
  readonly onRefresh: () => void;
  readonly idleMinutes?: number;
  readonly onLockStart?: () => void;
};

export function SessionLock({
  sessionRevision,
  ko,
  onRefresh,
  idleMinutes,
  onLockStart,
}: SessionLockProps) {
  const [phase, setPhase] = useState<LockPhase>("idle");

  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descriptionId = `${baseId}-description`;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const latestRef = useRef({ sessionRevision, onRefresh, onLockStart });
  latestRef.current = { sessionRevision, onRefresh, onLockStart };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const beginLock = useCallback(() => {
    if (busyRef.current) return;
    busyRef.current = true;
    latestRef.current.onLockStart?.();
    setPhase("locking");

    const revision = latestRef.current.sessionRevision;
    void (async () => {
      const loggedOut = await requestServerLogout(revision);
      if (!aliveRef.current) return;
      if (loggedOut) {
        if (claimLogoutNavigation(revision)) {
          window.location.replace("/auth/fresh");
        }
        return;
      }
      busyRef.current = false;
      setPhase("failed");
      latestRef.current.onRefresh();
    })();
  }, []);

  const idleDisabled = idleMinutes === 0;
  const configuredIdleMinutes =
    typeof idleMinutes === "number" &&
    Number.isFinite(idleMinutes) &&
    idleMinutes > 0
      ? idleMinutes
      : DEFAULT_IDLE_MINUTES;
  const idleMs = Math.min(
    MAX_TIMER_MS,
    Math.max(1, Math.round(configuredIdleMinutes * 60_000)),
  );

  useEffect(() => {
    if (phase !== "idle" || idleDisabled) return;
    let timer: number | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const resetTimer = () => {
      clearTimer();
      timer = window.setTimeout(() => {
        timer = null;
        beginLock();
      }, idleMs);
    };
    const onActivity = () => {
      if (!busyRef.current) resetTimer();
    };

    resetTimer();
    for (const eventName of ACTIVITY_EVENTS) {
      window.addEventListener(eventName, onActivity, {
        passive: true,
        capture: true,
      });
    }
    return () => {
      clearTimer();
      for (const eventName of ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, onActivity, true);
      }
    };
  }, [beginLock, idleDisabled, idleMs, phase, sessionRevision]);

  useEffect(() => {
    if (phase === "locking") {
      dialogRef.current?.focus();
    } else if (phase === "failed") {
      retryRef.current?.focus();
    }
  }, [phase]);

  useEffect(() => {
    if (phase === "idle") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (dialog === null) return;
      if (event.key === "Tab") {
        event.stopPropagation();
        trapTabKey(event, dialog);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [phase]);

  return (
    <div className="rc-session-lock">
      <button
        type="button"
        className="rc-session-lock__button"
        onClick={beginLock}
        disabled={phase !== "idle"}
        aria-label={ko ? "세션 잠금" : "Lock session"}
        title={ko ? "세션 잠금" : "Lock session"}
      >
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          aria-hidden="true"
          focusable="false"
        >
          <rect
            x="5"
            y="11"
            width="14"
            height="10"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <path
            d="M8 11V8a4 4 0 0 1 8 0v3"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </button>

      {phase !== "idle" ? (
        <div className="rc-session-lock__overlay">
          <div
            ref={dialogRef}
            className="rc-session-lock__dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            aria-busy={phase === "locking"}
            tabIndex={-1}
          >
            {phase === "locking" ? (
              <>
                <div className="rc-session-lock__heading">
                  <span
                    className="rc-session-lock__spinner"
                    aria-hidden="true"
                  />
                  <h2 id={titleId} className="rc-session-lock__title">
                    {ko ? "세션 잠금 중" : "Locking session"}
                  </h2>
                </div>
                <p
                  id={descriptionId}
                  className="rc-session-lock__text"
                  role="status"
                >
                  {ko
                    ? "서버에서 세션을 로그아웃하는 중입니다."
                    : "Signing out your session on the server."}
                </p>
              </>
            ) : (
              <>
                <h2 id={titleId} className="rc-session-lock__title">
                  {ko ? "세션을 잠그지 못했습니다" : "Couldn't lock session"}
                </h2>
                <p id={descriptionId} className="rc-session-lock__text">
                  {ko
                    ? "서버가 세션을 로그아웃하지 못했습니다. 다시 시도해 주세요."
                    : "The server could not sign out this session. Please try again."}
                </p>
                <div className="rc-session-lock__actions">
                  <button
                    ref={retryRef}
                    type="button"
                    className="rc-session-lock__retry"
                    onClick={beginLock}
                  >
                    {ko ? "다시 시도" : "Retry"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
