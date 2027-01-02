import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ManagementSession } from "../contracts.ts";
import { IconCheck, IconLock, IconShieldCheck, IconWarn } from "../../Icons.tsx";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import { parseSessionDuty } from "./EmployeeDesk.tsx";
import { ModuleCatalog } from "./ModuleCatalog.tsx";
import {
  CONSOLE_SETTINGS_EVENT, FRAME_SETTINGS_SOURCE, SHELL_DEFAULTS, normalizeSnapshot,
  resolvedTheme, safeDestinationUrl, shellErrorText,
  type ShellSettings, type ShellSnapshot, type LanguagePref, type ThemePref,
} from "./FrameTools.tsx";
import "./consoleAppearance.css";

export type ConsoleAppearanceProps = {
  readonly session: ManagementSession;
  readonly ko: boolean;
  readonly admin: boolean;
  readonly blocked?: unknown;
};

type ConsoleApi = ReturnType<typeof useConsoleApi>;

const API_IDS = new WeakMap<object, number>();
let nextApiId = 1;

function apiIdentity(api: ConsoleApi): string {
  let id = API_IDS.get(api);
  if (id === undefined) {
    id = nextApiId;
    nextApiId += 1;
    API_IDS.set(api, id);
  }
  return `api-${id}`;
}

function scopeIdentity(session: ManagementSession): string {
  const sites = session.scope.sites.map(site => site.id).sort();
  const groups = session.scope.groups.map(group => `${group.siteId}:${group.id}`).sort();
  const systems = session.scope.os.map(system => system.id).sort();
  return JSON.stringify([
    session.organization.id,
    session.principal.id,
    session.scopeRevision,
    sites,
    groups,
    systems,
  ]);
}

type TabId = "theme" | "surface" | "typography" | "layout" | "security";
type Phase = "loading" | "ready" | "error";
type ErrorInfo = { readonly status: number; readonly code: string };
type SavedKind = "save" | "reset" | null;

type Choice<T extends string> = {
  readonly id: T;
  readonly ko: string;
  readonly en: string;
};

const TABS: readonly { readonly id: TabId; readonly ko: string; readonly en: string }[] = [
  { id: "theme", ko: "테마 · 색상", en: "Theme · Color" },
  { id: "surface", ko: "표면 소재", en: "Surface" },
  { id: "typography", ko: "글꼴 · 타이포", en: "Font · Typography" },
  { id: "layout", ko: "밀도 · 모서리 · 모션", en: "Density · Radius · Motion" },
  { id: "security", ko: "연결 · 보안", en: "Connection · Security" },
];

type Palette = {
  readonly id: string;
  readonly ko: string;
  readonly en: string;
  readonly purposeKo: string;
  readonly purposeEn: string;
  readonly accent: string;
  readonly accent2: string;
  readonly swatch: readonly string[];
};

const CLASSIC_PRESET: Palette = {
  id: "classic",
  ko: "KLIC Blue × Rete",
  en: "KLIC Blue × Rete",
  purposeKo: "일상 운영을 위한 기본 블루",
  purposeEn: "Default blue for everyday operations",
  accent: "#245fc2",
  accent2: "#f5dc3b",
  swatch: ["#245fc2", "#2641b9", "#132c46", "#fbfcfe", "#f5dc3b"],
};

// Effective --rc-accent for the mono preset in frame.css's dark palette.
const MONO_DARK_ACCENT = "#5a606c";

const PRESETS: readonly Palette[] = [
  CLASSIC_PRESET,
  {
    id: "royal-blue",
    ko: "Royal Blue",
    en: "Royal Blue",
    purposeKo: "선명한 파랑 중심의 집중 작업",
    purposeEn: "Vivid blue for focused work",
    accent: "#2563eb",
    accent2: "#f5dc3b",
    swatch: ["#2563eb", "#3730a3", "#172554", "#f8faff", "#f5dc3b"],
  },
  {
    id: "ink",
    ko: "Ink Navy",
    en: "Ink Navy",
    purposeKo: "깊은 네이비의 차분한 관제 화면",
    purposeEn: "Calm deep navy for monitoring",
    accent: "#1e3a5f",
    accent2: "#f5dc3b",
    swatch: ["#1e3a5f", "#2b547e", "#132c46", "#f7f9fc", "#f5dc3b"],
  },
  {
    id: "forest",
    ko: "Emerald Ops",
    en: "Emerald Ops",
    purposeKo: "에메랄드 계열의 균형 잡힌 운영",
    purposeEn: "Balanced emerald for operations",
    accent: "#0f766e",
    accent2: "#f5dc3b",
    swatch: ["#0f766e", "#047857", "#102e2b", "#f6fbfa", "#f5dc3b"],
  },
  {
    id: "royal",
    ko: "Violet Studio",
    en: "Violet Studio",
    purposeKo: "보라 계열의 창작·기획 작업",
    purposeEn: "Violet tone for creative planning",
    accent: "#6d28d9",
    accent2: "#f5dc3b",
    swatch: ["#6d28d9", "#4338ca", "#241744", "#faf8ff", "#f5dc3b"],
  },
  {
    id: "mono",
    ko: "Rete 클래식",
    en: "Rete Classic",
    purposeKo: "흑백 대비를 살린 클래식 화면",
    purposeEn: "High-contrast monochrome classic",
    accent: "#111318",
    accent2: "#f5dc3b",
    swatch: ["#111318", "#5a606c", "#d4d8e0", "#ffffff", "#f5dc3b"],
  },
];

const LEGACY_AMBER: Palette = {
  id: "amber",
  ko: "레거시 앰버",
  en: "Legacy Amber",
  purposeKo: "이전 버전에서 저장된 앰버 팔레트",
  purposeEn: "Amber palette saved from an earlier version",
  accent: "#b45309",
  accent2: "#fcd34d",
  swatch: ["#b45309", "#fcd34d", "#78350f"],
};

const THEME_CHOICES: readonly Choice<ThemePref>[] = [
  { id: "system", ko: "시스템", en: "System" },
  { id: "light", ko: "라이트", en: "Light" },
  { id: "dark", ko: "다크", en: "Dark" },
];

const LANGUAGE_CHOICES: readonly Choice<LanguagePref>[] = [
  { id: "system", ko: "시스템", en: "System" },
  { id: "ko", ko: "한국어", en: "Korean" },
  { id: "en", ko: "English", en: "English" },
];

const SURFACE_CHOICES: readonly Choice<"solid" | "glass">[] = [
  { id: "solid", ko: "단색", en: "Solid" },
  { id: "glass", ko: "유리", en: "Glass" },
];

const FONT_CHOICES: readonly Choice<"system" | "sans" | "mono">[] = [
  { id: "system", ko: "시스템", en: "System" },
  { id: "sans", ko: "산세리프", en: "Sans serif" },
  { id: "mono", ko: "모노스페이스", en: "Monospace" },
];

const DENSITY_CHOICES: readonly Choice<"compact" | "normal" | "comfortable">[] = [
  { id: "compact", ko: "촘촘하게", en: "Compact" },
  { id: "normal", ko: "보통", en: "Normal" },
  { id: "comfortable", ko: "넉넉하게", en: "Comfortable" },
];

const RADIUS_CHOICES: readonly Choice<"square" | "normal" | "round">[] = [
  { id: "square", ko: "각지게", en: "Square" },
  { id: "normal", ko: "보통", en: "Normal" },
  { id: "round", ko: "둥글게", en: "Round" },
];

const MOTION_CHOICES: readonly Choice<"system" | "reduced" | "full">[] = [
  { id: "system", ko: "시스템", en: "System" },
  { id: "reduced", ko: "최소화", en: "Reduced" },
  { id: "full", ko: "전체", en: "Full" },
];

const IDLE_VALUES = [0, 5, 15, 30, 60] as const;

function text(ko: boolean, korean: string, english: string): string {
  return ko ? korean : english;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbort(error: unknown): boolean {
  return isRecord(error) && error.name === "AbortError";
}

function toErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof ConsoleError) return { status: error.status, code: error.code };
  return { status: 0, code: "network-error" };
}

function sameSettings(a: ShellSettings, b: ShellSettings): boolean {
  return a.theme === b.theme && a.language === b.language && a.preset === b.preset &&
    a.surface === b.surface && a.font === b.font && a.density === b.density &&
    a.radius === b.radius && a.motion === b.motion && a.idleMinutes === b.idleMinutes;
}

// A shell.read or frame event that resolves after a newer snapshot was installed
// must not roll the panel back to an older revision.
function isRegressiveRevision(next: ShellSnapshot, previous: ShellSnapshot | null): boolean {
  return previous !== null && next.revision < previous.revision;
}

function changedFields(next: ShellSettings, base: ShellSettings): Partial<ShellSettings> {
  const patch: { -readonly [K in keyof ShellSettings]?: ShellSettings[K] } = {};
  if (next.theme !== base.theme) patch.theme = next.theme;
  if (next.language !== base.language) patch.language = next.language;
  if (next.preset !== base.preset) patch.preset = next.preset;
  if (next.surface !== base.surface) patch.surface = next.surface;
  if (next.font !== base.font) patch.font = next.font;
  if (next.density !== base.density) patch.density = next.density;
  if (next.radius !== base.radius) patch.radius = next.radius;
  if (next.motion !== base.motion) patch.motion = next.motion;
  if (next.idleMinutes !== base.idleMinutes) patch.idleMinutes = next.idleMinutes;
  return patch;
}

type SettingKey = keyof ShellSettings;
type PendingIntent =
  | { readonly kind: "save"; readonly keys: readonly SettingKey[] }
  | { readonly kind: "reset"; readonly target: ShellSettings };

const SETTING_KEYS: readonly SettingKey[] = [
  "theme", "language", "preset", "surface", "font", "density", "radius", "motion", "idleMinutes",
];

function dirtyKeys(next: ShellSettings, base: ShellSettings): SettingKey[] {
  const patch = changedFields(next, base);
  return SETTING_KEYS.filter(key => Object.prototype.hasOwnProperty.call(patch, key));
}

function mergeSettings(base: ShellSettings, source: ShellSettings, keys: readonly SettingKey[]): ShellSettings {
  return {
    theme: keys.includes("theme") ? source.theme : base.theme,
    language: keys.includes("language") ? source.language : base.language,
    preset: keys.includes("preset") ? source.preset : base.preset,
    surface: keys.includes("surface") ? source.surface : base.surface,
    font: keys.includes("font") ? source.font : base.font,
    density: keys.includes("density") ? source.density : base.density,
    radius: keys.includes("radius") ? source.radius : base.radius,
    motion: keys.includes("motion") ? source.motion : base.motion,
    idleMinutes: keys.includes("idleMinutes") ? source.idleMinutes : base.idleMinutes,
  };
}

function presetOf(id: string): Palette {
  if (id === LEGACY_AMBER.id) return LEGACY_AMBER;
  return PRESETS.find(preset => preset.id === id) ?? CLASSIC_PRESET;
}

function choiceLabel(
  choices: readonly { readonly id: string; readonly ko: string; readonly en: string }[],
  id: string,
  ko: boolean,
): string {
  const found = choices.find(choice => choice.id === id);
  return found ? (ko ? found.ko : found.en) : id;
}

function prefersLight(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  } catch {
    return true;
  }
}

function formatSyncedAt(value: string, ko: boolean): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      dateStyle: "short", timeStyle: "medium",
    }).format(date);
  } catch {
    return value;
  }
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function logoutLockReason(blocked: unknown, loadError: ErrorInfo | null, ko: boolean): string | null {
  const generic = text(ko, "서버에서 로그아웃이 잠겨 있습니다.", "Sign-out is locked by the server.");
  if (typeof blocked === "string" && blocked.trim()) return blocked.trim();
  if (isRecord(blocked)) {
    const explicit = stringField(blocked, ["lockReason", "logoutLockReason", "lockedReason", "reason", "message"]);
    const flagged = blocked.locked === true || blocked.blocked === true ||
      blocked.logoutLocked === true || blocked.signOutLocked === true;
    const statusText = stringField(blocked, ["code", "status", "state", "kind"]);
    const statusLooksLocked = statusText !== null && /lock|sign[-_ ]?out|logout|block|denied/i.test(statusText);
    if (flagged || statusLooksLocked) return explicit ?? statusText ?? generic;
  }
  if (loadError && (loadError.status === 423 || /lock|sign[-_ ]?out|logout|block/i.test(loadError.code))) {
    return loadError.status > 0 ? `${loadError.code} (${loadError.status})` : loadError.code;
  }
  return null;
}

function SegmentedControl<T extends string>({
  label, value, options, onChange, disabled, testId, row = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
  readonly disabled: boolean;
  readonly testId?: string;
  readonly row?: boolean;
}) {
  return (
    <div className={row ? "rc-ap-field rc-ap-field--row" : "rc-ap-field"} data-testid={testId}>
      <span className="rc-ap-field__label">{label}</span>
      <div className="rc-ap-seg" role="group" aria-label={label}>
        {options.map(option => (
          <button
            key={option.id}
            type="button"
            className="rc-ap-seg__btn"
            aria-pressed={value === option.id}
            disabled={disabled}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function PresetGrid({
  value, onChange, disabled, ko,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly ko: boolean;
}) {
  const legacySelected = value === LEGACY_AMBER.id;
  const sectionLabel = text(ko, "색상 팔레트 · 6가지", "Color palettes · 6 colors");
  return (
    <fieldset className="rc-ap-fieldset rc-ap-fieldset--palettes" disabled={disabled}>
      <legend>{sectionLabel}</legend>
      {legacySelected && (
        <p className="rc-ap-legacy" data-testid="console-preset-amber">
          <span className="rc-ap-legacy__swatch" aria-hidden="true">
            {LEGACY_AMBER.swatch.map((color, index) => (
              <span key={`amber-${index}`} style={{ background: color }} />
            ))}
          </span>
          <span>
            {text(ko, "현재 선택: 레거시 앰버 (이전 프리셋)", "Current selection: Legacy Amber (earlier preset)")}
          </span>
        </p>
      )}
      <div className="rc-ap-presets" role="group" aria-label={sectionLabel}>
        {PRESETS.map(preset => {
          const selected = preset.id === value;
          return (
            <button
              key={preset.id}
              type="button"
              className="rc-ap-preset"
              aria-pressed={selected}
              disabled={disabled}
              data-testid={`console-preset-${preset.id}`}
              onClick={() => onChange(preset.id)}
            >
              <span className="rc-ap-preset__head">
                <span className="rc-ap-preset__name">{ko ? preset.ko : preset.en}</span>
                <span className="rc-ap-preset__check" aria-hidden="true">
                  {selected && <IconCheck size={14} />}
                </span>
              </span>
              <span className="rc-ap-preset__swatch" aria-hidden="true">
                {preset.swatch.map((color, index) => (
                  <span key={`${preset.id}-${index}`} style={{ background: color }} />
                ))}
              </span>
              <span className="rc-ap-preset__purpose">{ko ? preset.purposeKo : preset.purposeEn}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function PreviewStrip({
  settings, systemLight, ko,
}: {
  readonly settings: ShellSettings;
  readonly systemLight: boolean;
  readonly ko: boolean;
}) {
  const preset = presetOf(settings.preset);
  const theme = resolvedTheme(settings.theme, systemLight);
  const accent = preset.id === "mono" && theme === "dark" ? MONO_DARK_ACCENT : preset.accent;
  const statusItems: readonly { readonly key: string; readonly label: string; readonly value: string }[] = [
    { key: "surface", label: text(ko, "표면", "Surface"), value: choiceLabel(SURFACE_CHOICES, settings.surface, ko) },
    { key: "font", label: text(ko, "글꼴", "Font"), value: choiceLabel(FONT_CHOICES, settings.font, ko) },
    { key: "density", label: text(ko, "밀도", "Density"), value: choiceLabel(DENSITY_CHOICES, settings.density, ko) },
    { key: "radius", label: text(ko, "모서리", "Radius"), value: choiceLabel(RADIUS_CHOICES, settings.radius, ko) },
    { key: "motion", label: text(ko, "모션", "Motion"), value: choiceLabel(MOTION_CHOICES, settings.motion, ko) },
  ];
  return (
    <section
      className="rc-ap-preview"
      aria-label={text(ko, "환경 미리 보기", "Appearance preview")}
      data-testid="console-appearance-preview"
      data-preview-theme={theme}
      data-preview-surface={settings.surface}
      data-preview-font={settings.font}
      data-preview-density={settings.density}
      data-preview-radius={settings.radius}
      data-preview-motion={settings.motion}
      style={{ "--rc-ap-accent": accent, "--rc-ap-accent-2": preset.accent2 } as CSSProperties}
    >
      <div className="rc-ap-preview__top">
        <span className="rc-ap-preview__badge">{text(ko, "미리 보기", "Preview")}</span>
        <span className="rc-ap-preview__hint">
          {text(ko, "예시 화면 — 실제 기기·세션 정보 없음", "Illustrative sample — no real device or session data")}
        </span>
      </div>
      <div className="rc-ap-preview__card">
        <span className="rc-ap-preview__mark" aria-hidden="true" />
        <div className="rc-ap-preview__body">
          <strong className="rc-ap-preview__title">{ko ? preset.ko : preset.en}</strong>
          <p className="rc-ap-preview__status">
            {statusItems.map(item => (
              <span key={item.key} className="rc-ap-preview__item">
                <span className="rc-ap-preview__key">{item.label}</span>{" "}
                <span className="rc-ap-preview__value">{item.value}</span>
              </span>
            ))}
          </p>
        </div>
      </div>
    </section>
  );
}

function SecurityTab({
  session, snapshot, blocked, loadError, ko, disabled, admin, idleMinutes, onIdleMinutes,
  dirty, refreshing, refreshDisabled, refreshError, refreshed, onRefresh,
}: {
  readonly session: ManagementSession;
  readonly snapshot: ShellSnapshot | null;
  readonly blocked: unknown;
  readonly loadError: ErrorInfo | null;
  readonly ko: boolean;
  readonly disabled: boolean;
  readonly admin: boolean;
  readonly idleMinutes: number;
  readonly onIdleMinutes: (value: number) => void;
  readonly dirty: boolean;
  readonly refreshing: boolean;
  readonly refreshDisabled: boolean;
  readonly refreshError: ErrorInfo | null;
  readonly refreshed: boolean;
  readonly onRefresh: () => void;
}) {
  const sites = session.scope.sites;
  const groups = session.scope.groups;
  const systems = session.scope.os;
  const lockReason = logoutLockReason(blocked, loadError, ko);
  const relayAvailable = admin && session.principal.role === "admin";
  const showRefreshError = refreshError !== null && !dirty && !refreshing;
  const refreshHint = dirty
    ? text(
      ko,
      "저장하지 않은 변경 사항이 있어 새로 고칠 수 없습니다. 저장하거나 되돌린 뒤 다시 시도하세요.",
      "Refresh is unavailable while there are unsaved changes. Save or revert them first.",
    )
    : refreshing
      ? text(ko, "서버에서 최신 설정을 확인하는 중…", "Checking the latest settings on the server…")
      : refreshError !== null
        ? shellErrorText(refreshError, ko)
        : refreshed
          ? text(ko, "서버에서 최신 설정을 다시 불러왔습니다.", "Latest settings loaded from the server.")
          : text(
            ko,
            "서버에서 최신 설정과 세션 정보를 다시 확인합니다.",
            "Rechecks the latest settings and session state from the server.",
          );

  const destinationRows: Array<{ readonly key: string; readonly label: string; readonly href: string }> = [];
  if (snapshot) {
    const sources: ReadonlyArray<{ readonly key: "app" | "web" | "support" | "customer"; readonly ko: string; readonly en: string }> = [
      { key: "app", ko: "앱", en: "App" },
      { key: "web", ko: "웹 제어기", en: "Web controller" },
      { key: "support", ko: "지원 포털", en: "Support portal" },
      { key: "customer", ko: "고객 앱", en: "Customer app" },
    ];
    for (const source of sources) {
      const href = safeDestinationUrl(snapshot.destinations[source.key]);
      if (href) destinationRows.push({ key: source.key, label: text(ko, source.ko, source.en), href });
    }
  }

  return (
    <div className="rc-ap-security">
      <div className="rc-ap-security__head">
        <IconShieldCheck size={16} />
        <h3>{text(ko, "세션 및 연결", "Session and connection")}</h3>
      </div>
      <dl className="rc-ap-facts">
        <div>
          <dt>{text(ko, "조직", "Organization")}</dt>
          <dd>{session.organization.label} <code>{session.organization.id}</code></dd>
        </div>
        <div>
          <dt>{text(ko, "계정", "Account")}</dt>
          <dd>{session.principal.label} <code>{session.principal.id}</code></dd>
        </div>
        <div>
          <dt>{text(ko, "세션 범위", "Session scope")}</dt>
          <dd>
            <ul className="rc-ap-scope">
              <li>
                <span>{text(ko, `사업장 (${sites.length})`, `Sites (${sites.length})`)}</span>
                {sites.length === 0
                  ? <span className="rc-ap-muted">{text(ko, "없음", "None")}</span>
                  : sites.map(site => <code key={site.id}>{site.id}</code>)}
              </li>
              <li>
                <span>{text(ko, `그룹 (${groups.length})`, `Groups (${groups.length})`)}</span>
                {groups.length === 0
                  ? <span className="rc-ap-muted">{text(ko, "없음", "None")}</span>
                  : groups.map(group => <code key={`${group.siteId}:${group.id}`}>{group.id}</code>)}
              </li>
              <li>
                <span>{text(ko, `운영체제 (${systems.length})`, `Operating systems (${systems.length})`)}</span>
                {systems.length === 0
                  ? <span className="rc-ap-muted">{text(ko, "없음", "None")}</span>
                  : systems.map(system => <code key={system.id}>{system.id}</code>)}
              </li>
              <li>
                <span>{text(ko, "범위 리비전", "Scope revision")}</span>
                <code>{session.scopeRevision}</code>
              </li>
            </ul>
          </dd>
        </div>
        <div>
          <dt>{text(ko, "동기화 시각", "Synced at")}</dt>
          <dd><time dateTime={session.syncedAt}>{formatSyncedAt(session.syncedAt, ko)}</time></dd>
        </div>
        <div>
          <dt>{text(ko, "릴레이 데이터", "Relay data")}</dt>
          <dd>
            {relayAvailable ? (
              <a className="rc-ap-link" href="#/console/webhooks" data-testid="console-relay-link">
                {text(ko, "최신 릴레이 데이터 보기", "Open latest relay data")}
              </a>
            ) : (
              <span className="rc-ap-muted">
                {lockReason ?? text(ko, "관리자 권한이 필요합니다.", "Administrator access required.")}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>{text(ko, "연결 대상", "Connected targets")}</dt>
          <dd>
            {snapshot === null ? (
              <span className="rc-ap-muted">
                {loadError
                  ? shellErrorText(loadError, ko)
                  : text(ko, "셸 정보를 불러오는 중입니다.", "Loading shell information.")}
              </span>
            ) : destinationRows.length === 0 ? (
              <span className="rc-ap-muted">{text(ko, "연결된 대상 링크가 없습니다.", "No destination links available.")}</span>
            ) : (
              <ul className="rc-ap-links">
                {destinationRows.map(row => (
                  <li key={row.key}><a className="rc-ap-link" href={row.href}>{row.label}</a></li>
                ))}
              </ul>
            )}
          </dd>
        </div>
        <div>
          <dt>{text(ko, "로그아웃 잠금", "Sign-out lock")}</dt>
          <dd>
            {lockReason ? (
              <span className="rc-ap-warn"><IconLock size={14} /> {lockReason}</span>
            ) : (
              <span className="rc-ap-muted">
                {text(ko, "이 세션에 보고된 서버 로그아웃 잠금이 없습니다.", "No server sign-out lock reported for this session.")}
              </span>
            )}
          </dd>
        </div>
      </dl>
      <div className="rc-ap-field">
        <span className="rc-ap-field__label">{text(ko, "유휴 시 자동 잠금", "Idle sign-out")}</span>
        <div className="rc-ap-seg" role="group" aria-label={text(ko, "유휴 시 자동 잠금", "Idle sign-out")}>
          {IDLE_VALUES.map(value => (
            <button
              key={value}
              type="button"
              className="rc-ap-seg__btn"
              aria-pressed={idleMinutes === value}
              disabled={disabled}
              onClick={() => onIdleMinutes(value)}
            >
              {value === 0 ? text(ko, "사용 안 함", "Off") : text(ko, `${value}분`, `${value} min`)}
            </button>
          ))}
        </div>
        <p className="rc-ap-note">
          {text(ko, "지정한 유휴 시간이 지나면 콘솔 세션을 잠급니다.", "Locks the console session after the selected idle time.")}
        </p>
      </div>
      <section
        className="rc-ap-settings-block"
        aria-labelledby="rc-ap-web-settings-title"
        data-testid="settings-web"
      >
        <div className="rc-ap-settings-block__head">
          <div className="rc-ap-settings-block__text">
            <h3 id="rc-ap-web-settings-title">{text(ko, "웹 설정", "Web settings")}</h3>
            <p className="rc-ap-note">
              {text(
                ko,
                "웹 세션에서는 유휴 시 자동 로그아웃과 설정 새로고침만 서버 설정으로 동작합니다. 아래 항목은 배포에서 관리되며 여기서는 값을 바꿀 수 없습니다.",
                "For web sessions, only idle sign-out and settings refresh use server-backed settings. The items below are managed by the deployment and cannot be changed here.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="rc-ap-btn"
            onClick={onRefresh}
            disabled={refreshDisabled}
            aria-describedby="rc-ap-refresh-hint"
            data-testid="settings-refresh"
          >
            {text(ko, "설정 새로고침", "Refresh settings")}
          </button>
        </div>
        <p
          id="rc-ap-refresh-hint"
          className={showRefreshError
            ? "rc-ap-settings-block__hint rc-ap-settings-block__hint--error"
            : "rc-ap-settings-block__hint"}
          role={showRefreshError ? "alert" : "status"}
          aria-live="polite"
        >
          {refreshHint}
        </p>
        <div className="rc-ap-settings-grid">
          <section
            className="rc-ap-setting"
            data-testid="settings-relay-address"
            aria-labelledby="rc-ap-setting-relay-address-title"
          >
            <div className="rc-ap-setting__head">
              <h4 id="rc-ap-setting-relay-address-title" className="rc-ap-setting__title">
                <label htmlFor="rc-ap-setting-relay-address">{text(ko, "릴레이 주소", "Relay address")}</label>
              </h4>
              <span className="rc-ap-setting__tag">{text(ko, "읽기 전용", "Read-only")}</span>
            </div>
            <input
              id="rc-ap-setting-relay-address"
              className="rc-ap-input"
              type="url"
              value=""
              placeholder={text(ko, "배포 설정에서 관리", "Managed by deployment")}
              readOnly
              disabled
              autoComplete="off"
              spellCheck={false}
              aria-describedby="rc-ap-setting-relay-address-reason"
            />
            <p id="rc-ap-setting-relay-address-reason" className="rc-ap-setting__reason">
              {text(
                ko,
                "릴레이 주소는 서버에서 관리하므로 여기서 변경할 수 없습니다.",
                "The server manages the relay address. You cannot change it here.",
              )}
            </p>
          </section>
          <section
            className="rc-ap-setting"
            data-testid="settings-sync-interval"
            aria-labelledby="rc-ap-setting-sync-interval-title"
          >
            <div className="rc-ap-setting__head">
              <h4 id="rc-ap-setting-sync-interval-title" className="rc-ap-setting__title">
                <label htmlFor="rc-ap-setting-sync-interval">{text(ko, "동기화 간격", "Sync interval")}</label>
              </h4>
              <span className="rc-ap-setting__tag">{text(ko, "읽기 전용", "Read-only")}</span>
            </div>
            <select
              id="rc-ap-setting-sync-interval"
              className="rc-ap-select"
              defaultValue="fixed"
              disabled
              aria-describedby="rc-ap-setting-sync-interval-reason"
            >
              <option value="fixed">{text(ko, "고정 · 수동 동기화", "Fixed · manual sync")}</option>
            </select>
            <p id="rc-ap-setting-sync-interval-reason" className="rc-ap-setting__reason">
              {text(
                ko,
                "동기화 간격은 서버에서 관리하므로 여기서 변경할 수 없습니다. 필요할 때 설정을 새로고침하세요.",
                "The server sets the sync interval. You cannot change it here. Refresh settings manually when needed.",
              )}
            </p>
          </section>
          <section
            className="rc-ap-setting"
            data-testid="settings-app-lock"
            aria-labelledby="rc-ap-setting-app-lock-title"
          >
            <div className="rc-ap-setting__head">
              <h4 id="rc-ap-setting-app-lock-title" className="rc-ap-setting__title">
                {text(ko, "앱 잠금", "App lock")}
              </h4>
              <span className="rc-ap-setting__tag">{text(ko, "읽기 전용", "Read-only")}</span>
            </div>
            <label className="rc-ap-check" htmlFor="rc-ap-setting-app-lock">
              <input
                id="rc-ap-setting-app-lock"
                className="rc-ap-check__box"
                type="checkbox"
                disabled
                aria-label={text(ko, "앱 잠금", "App lock")}
                aria-describedby="rc-ap-setting-app-lock-reason"
              />
              <span className="rc-ap-check__text">
                {text(ko, "네이티브 앱에서 유휴 시 잠금", "Lock when idle in the native app")}
              </span>
            </label>
            <p id="rc-ap-setting-app-lock-reason" className="rc-ap-setting__reason">
              {text(
                ko,
                "앱 잠금은 웹에서 사용할 수 없습니다. 브라우저에서는 유휴 로그아웃을 설정하세요.",
                "App lock is unavailable in the browser. Use idle sign-out for web sessions.",
              )}
            </p>
          </section>
        </div>
      </section>
    </div>
  );
}

export function ConsoleAppearance(props: ConsoleAppearanceProps) {
  const api = useConsoleApi();
  const instanceKey = `${scopeIdentity(props.session)}\u0000${apiIdentity(api)}`;
  return <ConsoleAppearancePanel key={instanceKey} {...props} api={api} />;
}

function ConsoleAppearancePanel({
  session, ko, admin, blocked, api,
}: ConsoleAppearanceProps & { readonly api: ConsoleApi }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [snapshot, setSnapshot] = useState<ShellSnapshot | null>(null);
  const [draft, setDraft] = useState<ShellSettings>(SHELL_DEFAULTS);
  const [loadError, setLoadError] = useState<ErrorInfo | null>(null);
  const [saveError, setSaveError] = useState<ErrorInfo | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<ErrorInfo | null>(null);
  const [refreshed, setRefreshed] = useState(false);
  const [savedKind, setSavedKind] = useState<SavedKind>(null);
  const [externalNotice, setExternalNotice] = useState(false);
  const [tab, setTab] = useState<TabId>("theme");
  const [systemLight, setSystemLight] = useState<boolean>(prefersLight);

  const sessionKey = `${session.organization.id}\u0000${session.principal.id}`;
  const sessionScope = scopeIdentity(session);
  const generationRef = useRef(0);
  const aliveRef = useRef(true);
  const savingRef = useRef(false);
  const refreshingRef = useRef(false);
  const snapshotRef = useRef<ShellSnapshot | null>(null);
  const draftRef = useRef<ShellSettings>(SHELL_DEFAULTS);
  const pendingRef = useRef<PendingIntent | null>(null);
  const conflictRefreshedRef = useRef(false);
  const isCurrent = useCallback(
    (gen: number) => aliveRef.current && gen === generationRef.current,
    [],
  );
  snapshotRef.current = snapshot;
  draftRef.current = draft;

  const dispatchAppearance = useCallback((next: ShellSnapshot) => {
    if (typeof window === "undefined" || !aliveRef.current) return;
    window.dispatchEvent(new CustomEvent(CONSOLE_SETTINGS_EVENT, {
      detail: { source: "appearance", snapshot: next, scope: sessionScope, api },
    }));
  }, [api, sessionScope]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let media: MediaQueryList;
    try {
      media = window.matchMedia("(prefers-color-scheme: light)");
    } catch {
      return;
    }
    const onChange = () => setSystemLight(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const load = useCallback(async (initial: boolean) => {
    if (!aliveRef.current) return;
    const gen = ++generationRef.current;
    pendingRef.current = null;
    conflictRefreshedRef.current = false;
    if (initial) {
      setPhase("loading");
      setLoadError(null);
      setSaveError(null);
      setConflict(false);
      setSavedKind(null);
      setRefreshError(null);
      setRefreshed(false);
    }
    try {
      const raw = await api<unknown>("shell.read", {});
      if (!isCurrent(gen)) return;
      const next = normalizeSnapshot(raw);
      if (!next) {
        setLoadError({ status: 502, code: "invalid_response" });
        if (initial || snapshotRef.current === null) setPhase("error");
        return;
      }
      if (isRegressiveRevision(next, snapshotRef.current)) {
        if (initial) {
          setPhase("ready");
          setLoadError(null);
        }
        return;
      }
      snapshotRef.current = next;
      draftRef.current = next.settings;
      setSnapshot(next);
      setDraft(next.settings);
      setPhase("ready");
      setLoadError(null);
      setExternalNotice(false);
      setSavedKind(null);
      setSaveError(null);
      setConflict(false);
      setRefreshError(null);
      setRefreshed(false);
    } catch (error) {
      if (!isCurrent(gen) || isAbort(error)) return;
      const info = toErrorInfo(error);
      if (info.status === 401) {
        pendingRef.current = null;
        conflictRefreshedRef.current = false;
      }
      setLoadError(info);
      if (initial || snapshotRef.current === null) setPhase("error");
    }
  }, [api, isCurrent]);

  useEffect(() => {
    aliveRef.current = true;
    pendingRef.current = null;
    conflictRefreshedRef.current = false;
    savingRef.current = false;
    refreshingRef.current = false;
    setSaving(false);
    setRefreshing(false);
    void load(true);
    return () => {
      aliveRef.current = false;
      generationRef.current += 1;
      pendingRef.current = null;
      conflictRefreshedRef.current = false;
      savingRef.current = false;
      refreshingRef.current = false;
    };
  }, [load, sessionKey]);

  useEffect(() => {
    const onSettings = (event: Event) => {
      if (!aliveRef.current) return;
      const detail = (event as CustomEvent<unknown>).detail;
      if (isRecord(detail) && detail.source === "appearance") return;
      if (isRecord(detail) && detail.source === FRAME_SETTINGS_SOURCE) {
        const scoped = detail.scope !== undefined || detail.api !== undefined;
        if (scoped && (detail.scope !== sessionScope || detail.api !== api)) return;
        const next = normalizeSnapshot(detail.snapshot);
        if (next) {
          const previous = snapshotRef.current;
          if (isRegressiveRevision(next, previous)) return;
          const keys = previous ? dirtyKeys(draftRef.current, previous.settings) : [];
          snapshotRef.current = next;
          setSnapshot(next);
          setPhase("ready");
          setLoadError(null);
          setSaveError(null);
          setConflict(false);
          setSavedKind(null);
          conflictRefreshedRef.current = false;
          if (keys.length === 0) {
            draftRef.current = next.settings;
            setDraft(next.settings);
            setExternalNotice(false);
          } else {
            const merged = mergeSettings(next.settings, draftRef.current, keys);
            draftRef.current = merged;
            setDraft(merged);
            setExternalNotice(true);
          }
          return;
        }
      }
      void load(false);
    };
    window.addEventListener(CONSOLE_SETTINGS_EVENT, onSettings);
    return () => window.removeEventListener(CONSOLE_SETTINGS_EVENT, onSettings);
  }, [api, load, sessionScope]);

  const dirty = snapshot !== null && !sameSettings(snapshot.settings, draft);
  const disabled = phase === "loading" || saving || snapshot === null;
  const refreshDisabled = dirty || saving || refreshing || phase === "loading";
  const unsupported = loadError !== null &&
    (loadError.status === 404 || loadError.status === 405 || loadError.status === 501);
  const canReset = !disabled && !sameSettings(draft, SHELL_DEFAULTS);

  function update<K extends keyof ShellSettings>(key: K, value: ShellSettings[K]): void {
    const next = { ...draftRef.current, [key]: value };
    draftRef.current = next;
    pendingRef.current = null;
    conflictRefreshedRef.current = false;
    setDraft(next);
    setSavedKind(null);
    setSaveError(null);
    setConflict(false);
    setRefreshError(null);
    setRefreshed(false);
  }

  const handleFailure = useCallback(async (gen: number, error: unknown) => {
    if (isAbort(error) || !isCurrent(gen)) return;
    const info = toErrorInfo(error);
    if (info.status === 401) {
      pendingRef.current = null;
      conflictRefreshedRef.current = false;
    }
    const isConflict = info.status === 409 || info.code === "conflict" || info.code === "revision-conflict";
    if (!isConflict) {
      setSaveError(info);
      setConflict(false);
      setSavedKind(null);
      return;
    }
    setSaveError(info);
    setConflict(true);
    setSavedKind(null);
    try {
      if (!isCurrent(gen)) return;
      const raw = await api<unknown>("shell.read", {});
      if (!isCurrent(gen)) return;
      const read = normalizeSnapshot(raw);
      if (!read) throw new ConsoleError(502, "invalid_response");
      const applied = snapshotRef.current;
      const latest = applied !== null && isRegressiveRevision(read, applied) ? applied : read;
      if (latest !== applied) {
        snapshotRef.current = latest;
        setSnapshot(latest);
        dispatchAppearance(latest);
      }
      setPhase("ready");
      setLoadError(null);
      const keys = dirtyKeys(draftRef.current, latest.settings);
      const merged = keys.length > 0
        ? mergeSettings(latest.settings, draftRef.current, keys)
        : latest.settings;
      draftRef.current = merged;
      setDraft(merged);
      conflictRefreshedRef.current = true;
      setSaveError(info);
      setConflict(true);
      setSavedKind(null);
    } catch (readError) {
      if (isAbort(readError) || !isCurrent(gen)) return;
      conflictRefreshedRef.current = false;
      const readInfo = toErrorInfo(readError);
      if (readInfo.status === 401) pendingRef.current = null;
      setSaveError(readInfo);
      setConflict(true);
      setSavedKind(null);
    }
  }, [api, dispatchAppearance, isCurrent]);

  const performSave = useCallback(async (
    gen: number,
    base: ShellSnapshot,
    target: ShellSettings,
    kind: Exclude<SavedKind, null>,
  ) => {
    const patch = changedFields(target, base.settings);
    if (Object.keys(patch).length === 0) {
      if (!isCurrent(gen)) return;
      draftRef.current = base.settings;
      pendingRef.current = null;
      conflictRefreshedRef.current = false;
      setDraft(base.settings);
      if (kind === "reset") setSavedKind("reset");
      return;
    }
    const raw = await api<unknown>("shell.save", { revision: base.revision, settings: patch });
    if (!isCurrent(gen)) return;
    const next = normalizeSnapshot(raw);
    if (!next) throw new ConsoleError(502, "invalid_response");
    if (isRegressiveRevision(next, snapshotRef.current)) {
      pendingRef.current = null;
      conflictRefreshedRef.current = false;
      setSavedKind(kind);
      setSaveError(null);
      setConflict(false);
      setRefreshError(null);
      setRefreshed(false);
      return;
    }
    snapshotRef.current = next;
    draftRef.current = next.settings;
    pendingRef.current = null;
    conflictRefreshedRef.current = false;
    setSnapshot(next);
    setDraft(next.settings);
    setSavedKind(kind);
    setExternalNotice(false);
    setSaveError(null);
    setConflict(false);
    setRefreshError(null);
    setRefreshed(false);
    dispatchAppearance(next);
  }, [api, dispatchAppearance, isCurrent]);

  const run = useCallback(async (target: ShellSettings, kind: "save" | "reset") => {
    const base = snapshotRef.current;
    if (!base || savingRef.current || !aliveRef.current) return;
    const gen = ++generationRef.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setConflict(false);
    setSavedKind(null);
    conflictRefreshedRef.current = false;
    let sendTarget = target;
    if (kind === "reset") {
      pendingRef.current = { kind: "reset", target };
    } else {
      const keys = dirtyKeys(draftRef.current, base.settings);
      pendingRef.current = { kind: "save", keys };
      sendTarget = mergeSettings(base.settings, draftRef.current, keys);
    }
    try {
      await performSave(gen, base, sendTarget, kind);
    } catch (error) {
      await handleFailure(gen, error);
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  }, [performSave, handleFailure]);

  const retry = useCallback(async () => {
    if (savingRef.current || !aliveRef.current) return;
    const current = snapshotRef.current;
    if (!current) return;
    const gen = ++generationRef.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSavedKind(null);
    try {
      const pending = pendingRef.current;
      let base = current;
      if (!conflictRefreshedRef.current) {
        if (!isCurrent(gen)) return;
        const raw = await api<unknown>("shell.read", {});
        if (!isCurrent(gen)) return;
        const read = normalizeSnapshot(raw);
        if (!read) throw new ConsoleError(502, "invalid_response");
        const applied = snapshotRef.current;
        const latest = applied !== null && isRegressiveRevision(read, applied) ? applied : read;
        if (latest !== applied) {
          snapshotRef.current = latest;
          setSnapshot(latest);
          dispatchAppearance(latest);
        }
        setPhase("ready");
        setLoadError(null);
        base = latest;
        const preserveKeys = pending?.kind === "save"
          ? pending.keys
          : dirtyKeys(draftRef.current, base.settings);
        const merged = preserveKeys.length > 0
          ? mergeSettings(base.settings, draftRef.current, preserveKeys)
          : base.settings;
        draftRef.current = merged;
        setDraft(merged);
      }
      conflictRefreshedRef.current = false;
      if (!isCurrent(gen)) return;
      const currentBase = snapshotRef.current;
      if (currentBase !== null && isRegressiveRevision(base, currentBase)) base = currentBase;
      setConflict(false);
      if (pending?.kind === "reset") {
        await performSave(gen, base, pending.target, "reset");
      } else {
        const keys = pending?.kind === "save"
          ? pending.keys
          : dirtyKeys(draftRef.current, base.settings);
        const target = mergeSettings(base.settings, draftRef.current, keys);
        await performSave(gen, base, target, "save");
      }
    } catch (error) {
      await handleFailure(gen, error);
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  }, [api, dispatchAppearance, isCurrent, performSave, handleFailure]);

  const refresh = useCallback(async () => {
    if (refreshingRef.current || savingRef.current || !aliveRef.current) return;
    const current = snapshotRef.current;
    if (current && !sameSettings(current.settings, draftRef.current)) return;
    const gen = ++generationRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshError(null);
    setRefreshed(false);
    pendingRef.current = null;
    conflictRefreshedRef.current = false;
    try {
      const raw = await api<unknown>("shell.read", {});
      if (!isCurrent(gen)) return;
      const next = normalizeSnapshot(raw);
      if (!next) {
        setRefreshError({ status: 502, code: "invalid_response" });
        return;
      }
      const previous = snapshotRef.current;
      if (isRegressiveRevision(next, previous)) {
        setPhase("ready");
        return;
      }
      const keys = previous ? dirtyKeys(draftRef.current, previous.settings) : [];
      snapshotRef.current = next;
      setSnapshot(next);
      setPhase("ready");
      setLoadError(null);
      setSaveError(null);
      setConflict(false);
      setSavedKind(null);
      const merged = keys.length > 0
        ? mergeSettings(next.settings, draftRef.current, keys)
        : next.settings;
      draftRef.current = merged;
      setDraft(merged);
      setExternalNotice(keys.length > 0 && !sameSettings(merged, next.settings));
      setRefreshed(true);
      dispatchAppearance(next);
    } catch (error) {
      if (isAbort(error) || !isCurrent(gen)) return;
      const info = toErrorInfo(error);
      if (info.status === 401) {
        pendingRef.current = null;
        conflictRefreshedRef.current = false;
      }
      setRefreshError(info);
    } finally {
      refreshingRef.current = false;
      if (aliveRef.current) setRefreshing(false);
    }
  }, [api, dispatchAppearance, isCurrent]);

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex(item => item.id === tab);
    let nextIndex = index;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    const next = TABS[nextIndex];
    if (!next) return;
    setTab(next.id);
    if (typeof document !== "undefined") {
      document.getElementById(`rc-ap-tab-${next.id}`)?.focus();
    }
  };

  const statusText = saving
    ? text(ko, "저장 중…", "Saving…")
    : dirty
      ? text(ko, "저장되지 않은 변경 사항이 있습니다.", "You have unsaved changes.")
      : savedKind === "reset"
        ? text(ko, "기본값으로 초기화되었습니다.", "Reset to defaults.")
        : savedKind === "save"
          ? text(ko, "저장되었습니다.", "Saved.")
          : unsupported || phase === "error"
            ? text(ko, "셸 서비스를 사용할 수 없습니다.", "Shell service unavailable.")
            : text(ko, "변경 사항이 없습니다.", "No changes.");

  const personalModules = !admin &&
    session.principal.role === "viewer" &&
    parseSessionDuty(session).kind === "none";

  return (
    <>
    <section className="rc-ap" aria-labelledby="rc-ap-title" data-testid="console-appearance">
      <header className="rc-ap-head">
        <div className="rc-ap-head__text">
          <h1 id="rc-ap-title">{text(ko, "콘솔 환경 설정", "Console appearance")}</h1>
          <p>
            {text(
              ko,
              "테마, 표면, 글꼴과 화면 밀도를 조직 세션에 맞게 조정합니다.",
              "Tune theme, surface, type and spacing for your organization session.",
            )}
          </p>
        </div>
        <button
          type="button"
          className="rc-ap-btn rc-ap-btn--ghost"
          onClick={() => void run(SHELL_DEFAULTS, "reset")}
          disabled={!canReset}
          data-testid="console-appearance-reset"
        >
          {text(ko, "기본값으로 초기화", "Reset to defaults")}
        </button>
      </header>

      {phase === "loading" && (
        <div className="rc-ap-banner rc-ap-banner--info" role="status" data-testid="console-appearance-loading">
          <span className="rc-ap-spinner" aria-hidden="true" />
          {text(ko, "콘솔 환경 설정을 불러오는 중입니다…", "Loading console appearance…")}
        </div>
      )}

      {loadError && (
        <div className="rc-ap-banner rc-ap-banner--error" role="alert" data-testid="console-appearance-load-error">
          <IconWarn size={15} />
          <span>{shellErrorText(loadError, ko)}</span>
          {phase !== "loading" && (
            <button type="button" className="rc-ap-btn rc-ap-btn--small" onClick={() => void load(true)} disabled={saving}>
              {text(ko, "다시 시도", "Retry")}
            </button>
          )}
        </div>
      )}

      {conflict && (
        <div className="rc-ap-banner rc-ap-banner--warn" role="alert" data-testid="console-appearance-conflict">
          <IconWarn size={15} />
          <span>
            {text(
              ko,
              "다른 화면에서 설정이 변경되었습니다. 최신 설정을 불러오거나 다시 시도하세요.",
              "Settings changed elsewhere. Load the latest settings or try again.",
            )}
          </span>
          <span className="rc-ap-banner__actions">
            <button type="button" className="rc-ap-btn rc-ap-btn--small" onClick={() => void load(true)} disabled={saving}>
              {text(ko, "최신 설정 불러오기", "Load latest")}
            </button>
            <button type="button" className="rc-ap-btn rc-ap-btn--small" onClick={() => void retry()} disabled={saving}>
              {text(ko, "다시 시도", "Retry")}
            </button>
          </span>
        </div>
      )}

      {saveError && !conflict && (
        <div className="rc-ap-banner rc-ap-banner--error" role="alert" data-testid="console-appearance-save-error">
          <IconWarn size={15} />
          <span>{shellErrorText(saveError, ko)}</span>
          {snapshot !== null && (
            <button type="button" className="rc-ap-btn rc-ap-btn--small" onClick={() => void retry()} disabled={saving}>
              {text(ko, "다시 시도", "Retry")}
            </button>
          )}
        </div>
      )}

      {externalNotice && (
        <div className="rc-ap-banner rc-ap-banner--info" role="status" data-testid="console-appearance-external">
          <span>
            {text(
              ko,
              "다른 화면에서 설정이 변경되었습니다. 저장하면 현재 편집 내용이 적용됩니다.",
              "Settings changed elsewhere. Saving applies your current edits.",
            )}
          </span>
          <button type="button" className="rc-ap-btn rc-ap-btn--small" onClick={() => void load(true)} disabled={saving}>
            {text(ko, "최신 설정 불러오기", "Load latest")}
          </button>
        </div>
      )}

      {savedKind !== null && !dirty && (
        <div className="rc-ap-banner rc-ap-banner--success" role="status" data-testid="console-appearance-saved">
          <IconCheck size={15} />
          <span>
            {savedKind === "reset"
              ? text(ko, "기본값으로 초기화되었습니다.", "Reset to defaults.")
              : text(ko, "저장되었습니다.", "Saved.")}
          </span>
        </div>
      )}

      <PreviewStrip settings={draft} systemLight={systemLight} ko={ko} />

      <div className="rc-ap-surface">
      <div className="rc-ap-tabs" role="tablist" aria-label={text(ko, "환경 설정 항목", "Appearance sections")} onKeyDown={onTabKeyDown}>
        {TABS.map(item => (
          <button
            key={item.id}
            id={`rc-ap-tab-${item.id}`}
            type="button"
            role="tab"
            className="rc-ap-tabs__tab"
            aria-selected={tab === item.id}
            aria-controls={`rc-ap-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
          >
            {item.id === "security" && (
              <span className="rc-ap-tabs__icon" aria-hidden="true"><IconShieldCheck size={14} /></span>
            )}
            <span className="rc-ap-tabs__label">{ko ? item.ko : item.en}</span>
          </button>
        ))}
      </div>

      <div
        id={`rc-ap-panel-${tab}`}
        className="rc-ap-panel"
        role="tabpanel"
        aria-labelledby={`rc-ap-tab-${tab}`}
        tabIndex={0}
      >
        {tab === "theme" && (
          <div className="rc-ap-tab-body">
            <div className="rc-ap-theme-quick">
              <SegmentedControl
                label={text(ko, "화면 테마", "Color theme")}
                value={draft.theme}
                options={THEME_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
                onChange={value => update("theme", value)}
                disabled={disabled}
                testId="console-theme-mode"
                row
              />
              <p className="rc-ap-note">
                {text(
                  ko,
                  "시스템 테마는 운영체제의 라이트/다크 설정을 따릅니다.",
                  "System theme follows your operating system light or dark setting.",
                )}
              </p>
            </div>
            <PresetGrid value={draft.preset} onChange={value => update("preset", value)} disabled={disabled} ko={ko} />
          </div>
        )}

        {tab === "surface" && (
          <div className="rc-ap-tab-body">
            <SegmentedControl
              label={text(ko, "표면 소재", "Surface material")}
              value={draft.surface}
              options={SURFACE_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("surface", value)}
              disabled={disabled}
              testId="console-surface-mode"
            />
            <p className="rc-ap-note">
              {text(
                ko,
                "단색은 불투명 패널을, 유리는 반투명 유리 표면을 사용합니다.",
                "Solid uses opaque panels; Glass uses a translucent glass surface.",
              )}
            </p>
          </div>
        )}

        {tab === "typography" && (
          <div className="rc-ap-tab-body">
            <SegmentedControl
              label={text(ko, "글꼴", "Font")}
              value={draft.font}
              options={FONT_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("font", value)}
              disabled={disabled}
              testId="console-font"
            />
            <SegmentedControl
              label={text(ko, "표시 언어", "Interface language")}
              value={draft.language}
              options={LANGUAGE_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("language", value)}
              disabled={disabled}
              testId="console-language"
            />
            <p className="rc-ap-note">
              {text(
                ko,
                "표시 언어는 콘솔 프레임에 저장되며 시스템은 브라우저 언어를 따릅니다.",
                "The interface language is saved to the console frame; System follows the browser language.",
              )}
            </p>
          </div>
        )}

        {tab === "layout" && (
          <div className="rc-ap-tab-body">
            <SegmentedControl
              label={text(ko, "밀도", "Density")}
              value={draft.density}
              options={DENSITY_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("density", value)}
              disabled={disabled}
              testId="console-density"
            />
            <SegmentedControl
              label={text(ko, "모서리", "Corner radius")}
              value={draft.radius}
              options={RADIUS_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("radius", value)}
              disabled={disabled}
              testId="console-radius"
            />
            <SegmentedControl
              label={text(ko, "모션", "Motion")}
              value={draft.motion}
              options={MOTION_CHOICES.map(choice => ({ id: choice.id, label: ko ? choice.ko : choice.en }))}
              onChange={value => update("motion", value)}
              disabled={disabled}
              testId="console-motion"
            />
            <p className="rc-ap-note">
              {text(
                ko,
                "모션 '시스템'은 운영체제의 동작 줄이기 설정을 따릅니다.",
                "Motion System follows your operating system reduce-motion setting.",
              )}
            </p>
          </div>
        )}

        {tab === "security" && (
          <SecurityTab
            session={session}
            snapshot={snapshot}
            blocked={blocked}
            loadError={loadError}
            ko={ko}
            disabled={disabled}
            admin={admin}
            idleMinutes={draft.idleMinutes}
            onIdleMinutes={value => update("idleMinutes", value)}
            dirty={dirty}
            refreshing={refreshing}
            refreshDisabled={refreshDisabled}
            refreshError={refreshError}
            refreshed={refreshed}
            onRefresh={() => void refresh()}
          />
        )}
      </div>
      </div>

      <footer className="rc-ap-foot">
        <div className="rc-ap-foot__status" role="status" aria-live="polite">{statusText}</div>
        <button
          type="button"
          className="rc-ap-btn rc-ap-btn--primary"
          onClick={() => void run(draftRef.current, "save")}
          disabled={disabled || !dirty}
          data-testid="console-appearance-save"
        >
          {saving ? text(ko, "저장 중…", "Saving…") : text(ko, "저장", "Save")}
        </button>
      </footer>
    </section>
    {personalModules && (
      <details className="rc-ap-personal-modules" data-testid="personal-modules">
        <summary className="rc-ap-personal-modules__summary">
          <span className="rc-ap-personal-modules__caret" aria-hidden="true">▸</span>
          <span className="rc-ap-personal-modules__title">{text(ko, "개인 모듈", "Personal modules")}</span>
        </summary>
        <div className="rc-ap-personal-modules__body">
          <ModuleCatalog ko={ko} personalOnly />
        </div>
      </details>
    )}
    </>
  );
}
