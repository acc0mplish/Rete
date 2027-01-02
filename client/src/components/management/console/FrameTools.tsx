import { useEffect, useRef, useState } from "react";
import type { ComponentType } from "react";
import {
  IconAppWindow, IconArrow, IconGlobe, IconHistory, IconHome, IconLogOut,
  IconMoon, IconShieldCheck, IconSliders, IconSun, IconWarn,
} from "../../Icons.tsx";
import { OrganizationSwitch } from "./OrganizationSwitch.tsx";
import "./frameTools.css";

export type ThemePref = "light" | "dark" | "system";
export type LanguagePref = "ko" | "en" | "system";
export type ShellSettings = {
  readonly theme: ThemePref;
  readonly language: LanguagePref;
  readonly preset: string;
  readonly surface: string;
  readonly font: string;
  readonly density: string;
  readonly radius: string;
  readonly motion: string;
  readonly idleMinutes: number;
};
export type ShellNotification = {
  readonly id: string;
  readonly title: string;
  readonly at: number;
  readonly read: boolean;
};
export type ShellDestinations = {
  readonly app?: string;
  readonly web?: string;
  readonly support?: string;
  readonly customer?: string;
};
export type ShellSnapshot = {
  readonly organization: { readonly id: string; readonly label: string };
  readonly destinations: ShellDestinations;
  readonly notifications: readonly ShellNotification[];
  readonly unread: number;
  readonly badges: Readonly<Record<string, number>>;
  readonly settings: ShellSettings;
  readonly revision: number;
  readonly settingsFromServer?: boolean;
};
export type ShellErrorInfo = { readonly status: number; readonly code: string };

export const CONSOLE_SETTINGS_EVENT = "rete-console-settings";
export const FRAME_SETTINGS_SOURCE = "console-frame";
export const CONSOLE_LANGUAGE_KEY = "rete.console.lang";

export function browserKorean(): boolean {
  const tag = typeof navigator === "undefined" ? undefined : navigator.language;
  return !/^en(?:-|$)/i.test(tag ?? "");
}

export function clearRememberedLanguage(): void {
  try {
    localStorage.removeItem(CONSOLE_LANGUAGE_KEY);
  } catch {
    // storage unavailable
  }
}

export const PRESET_IDS = ["classic", "royal-blue", "ink", "forest", "royal", "mono", "amber"] as const;
export const SURFACE_IDS = ["solid", "glass"] as const;
export const FONT_IDS = ["system", "sans", "mono"] as const;
export const DENSITY_IDS = ["compact", "normal", "comfortable"] as const;
export const RADIUS_IDS = ["square", "normal", "round"] as const;
export const MOTION_IDS = ["system", "reduced", "full"] as const;
const IDLE_MINUTES = [0, 5, 15, 30, 60] as const;

export const SHELL_DEFAULTS: ShellSettings = {
  theme: "system",
  language: "system",
  preset: "classic",
  surface: "solid",
  font: "system",
  density: "normal",
  radius: "normal",
  motion: "system",
  idleMinutes: 0,
};

const APPROVAL_BADGE_ALIASES = [
  "approval", "approvals", "pendingApproval", "pendingApprovals", "pending_approvals",
  "remoteApproval", "remoteApprovals", "remote-approval", "approval-pending",
  "otpApproval", "approvalCount", "otp",
] as const;

type Glyph = ComponentType<{ size?: number; className?: string }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApprovalBadgeKey(key: string): boolean {
  return (APPROVAL_BADGE_ALIASES as readonly string[]).includes(key);
}

function validApprovalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function pickId<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function normalizeSettings(input: unknown): ShellSettings {
  const source = isRecord(input) ? input : {};
  const idle = source.idleMinutes;
  return {
    theme: pickId(source.theme, ["light", "dark", "system"] as const, "system"),
    language: pickId(source.language, ["ko", "en", "system"] as const, "system"),
    preset: pickId(source.preset, PRESET_IDS, "classic"),
    surface: pickId(source.surface, SURFACE_IDS, "solid"),
    font: pickId(source.font, FONT_IDS, "system"),
    density: pickId(source.density, DENSITY_IDS, "normal"),
    radius: pickId(source.radius, RADIUS_IDS, "normal"),
    motion: pickId(source.motion, MOTION_IDS, "system"),
    idleMinutes: typeof idle === "number" && (IDLE_MINUTES as readonly number[]).includes(idle) ? idle : 0,
  };
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeSnapshot(raw: unknown): ShellSnapshot | null {
  if (!isRecord(raw)) return null;
  const organization = raw.organization;
  if (!isRecord(organization) || typeof organization.id !== "string" || typeof organization.label !== "string") return null;
  const organizationId = organization.id;
  const organizationLabel = organization.label;
  const revision = typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0;
  const destinationSource = isRecord(raw.destinations) ? raw.destinations : {};
  const destinations: ShellDestinations = {
    app: optionalText(destinationSource.app),
    web: optionalText(destinationSource.web),
    support: optionalText(destinationSource.support),
    customer: optionalText(destinationSource.customer),
  };
  const notifications: ShellNotification[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.notifications)) {
    for (const entry of raw.notifications) {
      if (!isRecord(entry)) continue;
      const id = entry.id;
      const title = entry.title;
      const at = entry.at;
      const read = entry.read;
      if (typeof id !== "string" || typeof title !== "string") continue;
      if (typeof at !== "number" || !Number.isFinite(at) || typeof read !== "boolean") continue;
      if (seen.has(id)) continue;
      seen.add(id);
      notifications.push({ id, title, at, read });
    }
  }
  const badges: Record<string, number> = {};
  if (isRecord(raw.badges)) {
    for (const [key, value] of Object.entries(raw.badges)) {
      if (isApprovalBadgeKey(key)) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) badges[key] = value;
        else if (value === 0) badges[key] = 0;
        continue;
      }
      if (typeof value === "number" && Number.isFinite(value) && value > 0) badges[key] = Math.floor(value);
    }
  }
  const listUnread = notifications.reduce((total, item) => total + (item.read ? 0 : 1), 0);
  const unread = typeof raw.unread === "number" && Number.isFinite(raw.unread) && raw.unread >= 0
    ? Math.floor(raw.unread) : listUnread;
  return {
    organization: { id: organizationId, label: organizationLabel },
    destinations,
    notifications,
    unread,
    badges,
    settings: normalizeSettings(raw.settings),
    revision,
    settingsFromServer: isRecord(raw.settings),
  };
}

export function resolvedTheme(pref: ThemePref, systemLight: boolean): "light" | "dark" {
  return pref === "system" ? (systemLight ? "light" : "dark") : pref;
}

export function safeDestinationUrl(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|data|vbscript):/i.test(trimmed)) return null;
  try {
    const base = typeof window !== "undefined" && window.location.origin && window.location.origin !== "null"
      ? window.location.origin : "https://local.invalid";
    const parsed = new URL(trimmed, base);
    if (parsed.protocol === "javascript:" || parsed.protocol === "data:" || parsed.protocol === "vbscript:") return null;
  } catch {
    // Relative destinations resolve against the current origin at navigation time.
  }
  return trimmed;
}

const BADGE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  approval: APPROVAL_BADGE_ALIASES,
  support: ["support", "supportQueue", "support-queue", "supportTickets", "support-tickets", "tickets"],
  devices: ["devices", "deviceManagement", "device-management", "fleet"],
  groups: ["groups", "policies", "groups-policies"],
  modules: ["modules", "module-management"],
  webhooks: ["webhooks", "alerts"],
  audit: ["audit", "auditLog", "audit-log"],
  analytics: ["analytics", "reports", "resource-analytics"],
  members: ["members", "organizationMembers", "organization-members", "permissions"],
  organization: ["organization", "enrollment", "enrollments", "deployment"],
  rooms: ["rooms", "collaborationRooms", "collaboration-rooms"],
  teams: ["teams", "teamDirectory", "team-directory"],
  monitoring: ["monitoring", "alerts"],
  terminal: ["terminal", "cli", "remote-cli"],
  clients: ["clients", "advancedDevices", "advanced-devices"],
};

export function badgeCount(badges: Readonly<Record<string, number>>, key: string): number {
  const names = BADGE_ALIASES[key] ?? [key];
  for (const name of names) {
    const value = badges[name];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 0;
}

export function approvalBadgeCount(badges: Readonly<Record<string, number>>): number | null {
  for (const name of APPROVAL_BADGE_ALIASES) {
    if (!Object.prototype.hasOwnProperty.call(badges, name)) continue;
    return validApprovalCount(badges[name]);
  }
  return null;
}

export function formatBadge(count: number): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return safe > 99 ? "99+" : String(safe);
}

export function shellErrorText(error: ShellErrorInfo, ko: boolean): string {
  if (error.status === 404 || error.status === 405 || error.status === 501) {
    return ko ? "셸 서비스를 사용할 수 없습니다" : "Shell service unavailable";
  }
  if (error.status === 401 || error.status === 403) {
    return ko ? "세션 또는 권한 오류" : "Session or permission error";
  }
  if (error.status === 0) {
    if (error.code === "invalid_response") return ko ? "셸 응답 형식 오류" : "Invalid shell response";
    return ko ? "네트워크 오류" : "Network error";
  }
  const suffix = error.code ? ` · ${error.code}` : "";
  return ko ? `셸 동기화 오류 (${error.status}${suffix})` : `Shell sync error (${error.status}${suffix})`;
}

function isoTime(at: number): string | undefined {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function formatTime(at: number, ko: boolean): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return ko ? "시간 정보 없음" : "Time unavailable";
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function usePopover(locked = false) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (lockedRef.current) return;
      const wrap = wrapRef.current;
      if (wrap && event.target instanceof Node && !wrap.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || lockedRef.current) return;
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    wrapRef.current?.querySelector<HTMLElement>("[data-popover]")?.focus();
  }, [open]);
  return { open, setOpen, wrapRef, triggerRef };
}

function IconBell({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}

type DestinationLink = {
  readonly key: "app" | "web" | "support" | "customer";
  readonly href: string;
  readonly ko: string;
  readonly en: string;
  readonly icon: Glyph;
};

function destinationLinks(destinations: ShellDestinations): DestinationLink[] {
  const entries: ReadonlyArray<{
    readonly key: DestinationLink["key"];
    readonly value: string | undefined;
    readonly ko: string;
    readonly en: string;
    readonly icon: Glyph;
  }> = [
    { key: "app", value: destinations.app, ko: "앱", en: "APP", icon: IconAppWindow },
    { key: "web", value: destinations.web, ko: "웹 제어기", en: "Web controller", icon: IconGlobe },
    { key: "support", value: destinations.support, ko: "지원 포털", en: "Support portal", icon: IconHistory },
    { key: "customer", value: destinations.customer, ko: "고객 앱", en: "Customer app", icon: IconHome },
  ];
  const links: DestinationLink[] = [];
  for (const entry of entries) {
    const href = safeDestinationUrl(entry.value);
    if (href) links.push({ key: entry.key, href, ko: entry.ko, en: entry.en, icon: entry.icon });
  }
  return links;
}

export type FrameClientOpenProps = {
  readonly ko: boolean;
  readonly destinations: ShellDestinations;
};

export function FrameClientOpen({ ko, destinations }: FrameClientOpenProps) {
  const { open, setOpen, wrapRef, triggerRef } = usePopover();
  const app = safeDestinationUrl(destinations.app);
  const web = safeDestinationUrl(destinations.web);
  if (!app && !web) return null;
  const label = ko ? "클라이언트 열기" : "Open client";
  return (
    <div ref={wrapRef} className="rc-tools rc-client-open rc-desktop-tool">
      <button
        ref={triggerRef}
        type="button"
        className="rc-tool-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
      >
        <IconAppWindow size={17} />
        <span className="rc-tool-label">{ko ? "클라이언트" : "Client"}</span>
      </button>
      {open && (
        <div className="rc-tools-pop rc-client-pop" role="menu" aria-label={label} data-popover="true" tabIndex={-1}>
          <div className="rc-tools-head"><strong>{label}</strong></div>
          <div className="rc-tools-menu">
            {app && (
              <a
                href={app}
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="rc-tools-item"
                title={ko ? "새 창에서 앱 제어기 열기" : "Open app controller in a new tab"}
                onClick={() => setOpen(false)}
              >
                <IconAppWindow size={16} />
                <span className="rc-tools-item-label">{ko ? "앱 제어기" : "App controller"}</span>
                <IconArrow size={13} className="rc-shortcut-ext" />
              </a>
            )}
            {web && (
              <a
                href={web}
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="rc-tools-item"
                title={ko ? "새 창에서 웹 제어기 열기" : "Open web controller in a new tab"}
                onClick={() => setOpen(false)}
              >
                <IconGlobe size={16} />
                <span className="rc-tools-item-label">{ko ? "웹 제어기" : "Web controller"}</span>
                <IconArrow size={13} className="rc-shortcut-ext" />
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function FrameApprovalChip({ ko, count }: { readonly ko: boolean; readonly count: number | null }) {
  const known = validApprovalCount(count);
  const unavailable = known === null;
  const value = known ?? 0;
  const text = unavailable ? "—" : formatBadge(value);
  const label = unavailable
    ? (ko ? "원격 승인 대기 건수를 확인할 수 없음" : "Pending remote approvals count unavailable")
    : (ko ? `원격 승인 대기 ${text}건` : `${text} pending remote approvals`);
  return (
    <a
      className="rc-approval-chip rc-desktop-tool"
      href="#/console/approval"
      aria-label={label}
      title={ko ? "OTP · 원격 승인" : "OTP & remote approval"}
    >
      <IconShieldCheck size={16} />
      <span className="rc-approval-label">{ko ? "승인" : "Approvals"}</span>
      <span className="rc-approval-count" data-zero={!unavailable && value === 0 ? "true" : "false"} aria-hidden="true">{text}</span>
    </a>
  );
}

export type FrameShortcutsProps = {
  readonly ko: boolean;
  readonly destinations: ShellDestinations;
  readonly collapsed: boolean;
};

export function FrameShortcuts({ ko, destinations, collapsed }: FrameShortcutsProps) {
  const links = destinationLinks(destinations).filter((link) => link.key !== "web");
  if (links.length === 0) return null;
  const heading = ko ? "바로 가기" : "Shortcuts";
  return (
    <div className="rc-shortcuts" role="group" aria-label={heading}>
      <div className="rc-group-label rc-shortcuts-label">{heading}</div>
      {links.map((link) => {
        const Icon = link.icon;
        const label = ko ? link.ko : link.en;
        return (
          <a
            key={link.key}
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            title={collapsed ? label : (ko ? `${label} — 새 창` : `${label} — opens in a new tab`)}
            aria-label={ko ? `${label} — 새 창에서 열기` : `${label} — opens in a new tab`}
          >
            <Icon size={16} />
            <span>{label}</span>
            <IconArrow size={12} className="rc-shortcut-ext" />
          </a>
        );
      })}
    </div>
  );
}

type NotificationContentProps = {
  readonly ko: boolean;
  readonly snapshot: ShellSnapshot | null;
  readonly loading: boolean;
  readonly error: ShellErrorInfo | null;
  readonly acking: string | "all" | null;
  readonly onAck: (ids: readonly string[]) => void;
  readonly onRetry: () => void;
  readonly showTitle?: boolean;
};

function NotificationContent({
  ko, snapshot, loading, error, acking, onAck, onRetry, showTitle = true,
}: NotificationContentProps) {
  const unread = snapshot?.unread ?? 0;
  const unreadIds = snapshot ? snapshot.notifications.filter((item) => !item.read).map((item) => item.id) : [];
  const busy = acking !== null;
  if (!snapshot) {
    return (
      <>
        {error && (
          <div className="rc-tools-error" role="alert">
            <IconWarn size={14} />
            <span>{shellErrorText(error, ko)}</span>
            <button type="button" className="rc-tools-link" onClick={onRetry}>{ko ? "다시 시도" : "Retry"}</button>
          </div>
        )}
        <div className="rc-tools-empty" role="status">
          {loading
            ? (ko ? "알림을 불러오는 중입니다…" : "Loading notifications…")
            : !error
              ? (ko ? "알림 서비스를 사용할 수 없습니다." : "Notifications are unavailable.")
              : null}
        </div>
      </>
    );
  }
  return (
    <>
      <div className="rc-tools-head rc-notify-head">
        <div>
          {showTitle && <strong>{ko ? "알림" : "Notifications"}</strong>}
          <span>
            {unread > 0
              ? (ko ? `읽지 않음 ${formatBadge(unread)}개` : `${formatBadge(unread)} unread`)
              : (ko ? "모두 읽음" : "All caught up")}
          </span>
        </div>
        {unreadIds.length > 0 && (
          <button type="button" className="rc-tools-link" disabled={busy} onClick={() => onAck(unreadIds)}>
            {acking === "all"
              ? (ko ? "처리 중…" : "Marking…")
              : unread > unreadIds.length
                ? (ko ? `표시된 ${unreadIds.length}건 읽음` : `Mark ${unreadIds.length} shown as read`)
                : (ko ? "모두 읽음" : "Mark all read")}
          </button>
        )}
      </div>
      {error && (
        <div className="rc-tools-error" role="alert">
          <IconWarn size={14} />
          <span>{shellErrorText(error, ko)}</span>
          <button type="button" className="rc-tools-link" onClick={onRetry}>{ko ? "다시 시도" : "Retry"}</button>
        </div>
      )}
      {snapshot.notifications.length === 0 ? (
        <div className="rc-tools-empty">
          {unread > 0
            ? (ko ? "읽지 않은 알림이 있지만 항목을 표시할 수 없습니다." : "You have unread notifications, but their details are unavailable.")
            : (ko ? "새 알림이 없습니다." : "No notifications.")}
        </div>
      ) : (
        <ul className="rc-notify-list">
          {snapshot.notifications.map((item) => (
            <li key={item.id} className="rc-notify-item" data-read={item.read ? "true" : "false"}>
              <div className="rc-notify-main">
                <span className="rc-notify-dot" data-read={item.read ? "true" : "false"} aria-hidden="true" />
                <div className="rc-notify-text">
                  <span className="rc-notify-title">{item.title}</span>
                  <time dateTime={isoTime(item.at)}>{formatTime(item.at, ko)}</time>
                </div>
              </div>
              {item.read ? (
                <span className="rc-notify-read">{ko ? "읽음" : "Read"}</span>
              ) : (
                <button
                  type="button"
                  className="rc-tools-link rc-notify-ack"
                  disabled={busy}
                  onClick={() => onAck([item.id])}
                >
                  {acking === item.id ? (ko ? "처리 중…" : "Marking…") : (ko ? "읽음" : "Mark read")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export type FrameNotificationsProps = {
  readonly ko: boolean;
  readonly snapshot: ShellSnapshot | null;
  readonly loading: boolean;
  readonly error: ShellErrorInfo | null;
  readonly acking: string | "all" | null;
  readonly onAck: (ids: readonly string[]) => void;
  readonly onRetry: () => void;
};

export function FrameNotifications({
  ko, snapshot, loading, error, acking, onAck, onRetry,
}: FrameNotificationsProps) {
  const { open, setOpen, wrapRef, triggerRef } = usePopover();
  const unread = snapshot?.unread ?? 0;
  const bellLabel = unread > 0
    ? (ko ? `알림, 읽지 않음 ${formatBadge(unread)}개` : `Notifications, ${formatBadge(unread)} unread`)
    : (ko ? "알림" : "Notifications");
  return (
    <div ref={wrapRef} className="rc-tools rc-notify rc-desktop-tool">
      <button
        ref={triggerRef}
        type="button"
        className="rc-icon-btn rc-bell-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={bellLabel}
        title={bellLabel}
        onClick={() => setOpen((value) => !value)}
      >
        <IconBell size={18} />
        {unread > 0 && <span className="rc-bell-count" aria-hidden="true">{formatBadge(unread)}</span>}
      </button>
      {open && (
        <div className="rc-tools-pop rc-notify-pop" role="dialog" aria-label={ko ? "알림" : "Notifications"} data-popover="true" tabIndex={-1}>
          <NotificationContent
            ko={ko}
            snapshot={snapshot}
            loading={loading}
            error={error}
            acking={acking}
            onAck={onAck}
            onRetry={onRetry}
          />
        </div>
      )}
    </div>
  );
}

export type FrameMobileToolsProps = {
  readonly ko: boolean;
  readonly sessionRevision?: string;
  readonly organization: { readonly id: string; readonly label: string };
  readonly admin: boolean;
  readonly approvalCount: number | null;
  readonly destinations: ShellDestinations;
  readonly snapshot: ShellSnapshot | null;
  readonly loading: boolean;
  readonly error: ShellErrorInfo | null;
  readonly acking: string | "all" | null;
  readonly theme: "light" | "dark";
  readonly onTheme: () => void;
  readonly onLanguage: () => void;
  readonly onRefresh?: () => void;
  readonly onLogout: () => void;
  readonly onAck: (ids: readonly string[]) => void;
  readonly onRetry: () => void;
  readonly orgSwitching?: boolean;
  readonly onOrgSwitchingChange?: (switching: boolean) => void;
  readonly restricted?: boolean;
};

type FrameMobileOptionsProps = {
  readonly ko: boolean;
  readonly theme: "light" | "dark";
  readonly onTheme: () => void;
  readonly onLanguage: () => void;
  readonly onLogout: () => void;
};

function FrameMobileOptions({ ko, theme, onTheme, onLanguage, onLogout }: FrameMobileOptionsProps) {
  return (
    <div className="rc-tools-section rc-more-options">
      <button type="button" className="rc-tools-item" onClick={onTheme}>
        {theme === "dark" ? <IconSun size={16} /> : <IconMoon size={16} />}
        <span className="rc-tools-item-label">
          {theme === "dark"
            ? (ko ? "라이트 테마로 전환" : "Switch to light theme")
            : (ko ? "다크 테마로 전환" : "Switch to dark theme")}
        </span>
      </button>
      <button type="button" className="rc-tools-item" onClick={onLanguage}>
        <IconGlobe size={16} />
        <span className="rc-tools-item-label">{ko ? "영어로 전환" : "Switch to Korean"}</span>
      </button>
      <button type="button" className="rc-tools-item rc-tools-item--danger" onClick={onLogout}>
        <IconLogOut size={16} />
        <span className="rc-tools-item-label">{ko ? "로그아웃" : "Sign out"}</span>
      </button>
    </div>
  );
}

export function FrameMobileTools({
  ko, sessionRevision = "", organization, admin, approvalCount, destinations, snapshot, loading, error, acking,
  theme, onTheme, onLanguage, onRefresh = () => {}, onLogout, onAck, onRetry,
  orgSwitching: externalOrgSwitching = false, onOrgSwitchingChange, restricted = false,
}: FrameMobileToolsProps) {
  const [localOrgSwitching, setLocalOrgSwitching] = useState(false);
  const orgSwitching = localOrgSwitching || externalOrgSwitching;
  const handleOrgSwitchingChange = (active: boolean) => {
    setLocalOrgSwitching(active);
    onOrgSwitchingChange?.(active);
  };
  const { open, setOpen, wrapRef, triggerRef } = usePopover(orgSwitching);
  const links = destinationLinks(destinations);
  const approvalKnown = validApprovalCount(approvalCount);
  const approvalUnavailable = approvalKnown === null;
  const count = approvalKnown ?? 0;
  const approvalText = approvalUnavailable ? "—" : formatBadge(count);
  const approvalAria = approvalUnavailable
    ? (ko ? "원격 승인 대기, 건수를 확인할 수 없음" : "Pending remote approvals, count unavailable")
    : undefined;
  const triggerLabel = ko ? "도구 더보기" : "More tools";
  return (
    <div ref={wrapRef} className="rc-tools rc-more">
      <button
        ref={triggerRef}
        type="button"
        className="rc-icon-btn rc-more-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-busy={orgSwitching}
        onClick={() => {
          if (orgSwitching) return;
          setOpen((value) => !value);
        }}
      >
        <IconSliders size={18} />
      </button>
      {open && (
        <div className="rc-tools-pop rc-more-pop" role="dialog" aria-label={ko ? "도구" : "Tools"} data-popover="true" data-restricted={restricted ? "true" : undefined} tabIndex={-1}>
          {!restricted && (
            <div className="rc-tools-section">
              <div className="rc-tools-section-label">{ko ? "조직" : "Organization"}</div>
              <OrganizationSwitch
                sessionRevision={sessionRevision}
                organization={organization}
                ko={ko}
                onRefresh={onRefresh}
                onSwitchingChange={handleOrgSwitchingChange}
              />
            </div>
          )}
          {!orgSwitching && (
            <>
              {admin && !restricted && (
                <div className="rc-tools-section">
                  <a
                    href="#/console/approval"
                    className="rc-tools-item"
                    aria-label={approvalAria}
                    onClick={() => setOpen(false)}
                  >
                    <IconShieldCheck size={16} />
                    <span className="rc-tools-item-label">{ko ? "원격 승인 대기" : "Pending remote approvals"}</span>
                    <span className="rc-approval-count" data-zero={!approvalUnavailable && count === 0 ? "true" : "false"}>{approvalText}</span>
                  </a>
                </div>
              )}
              {!restricted && links.length > 0 && (
                <div className="rc-tools-section">
                  <div className="rc-tools-section-label">{ko ? "열기" : "Open"}</div>
                  {links.map((link) => {
                    const Icon = link.icon;
                    const label = ko ? link.ko : link.en;
                    return (
                      <a
                        key={link.key}
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rc-tools-item"
                        title={ko ? `${label} — 새 창` : `${label} — opens in a new tab`}
                        onClick={() => setOpen(false)}
                      >
                        <Icon size={16} />
                        <span className="rc-tools-item-label">{label}</span>
                        <IconArrow size={13} className="rc-shortcut-ext" />
                      </a>
                    );
                  })}
                </div>
              )}
              <FrameMobileOptions
                ko={ko}
                theme={theme}
                onTheme={() => {
                  onTheme();
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
                onLanguage={() => {
                  onLanguage();
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
                onLogout={() => { if (orgSwitching) return; setOpen(false); onLogout(); }}
              />
              <div className="rc-tools-section">
                <div className="rc-tools-section-label">{ko ? "알림" : "Notifications"}</div>
                <NotificationContent
                  ko={ko}
                  snapshot={snapshot}
                  loading={loading}
                  error={error}
                  acking={acking}
                  onAck={onAck}
                  onRetry={onRetry}
                  showTitle={false}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
