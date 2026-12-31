// 设置：齿轮按钮打开，占满窗口（不是弹出层），左边是各部分，右边是内容。Esc 或"返回"回到原来的页面。
//
// * 通用：外观、全屏悬浮条位置、连接时播放远程声音、语言、本机名称；
// * 本机（桌面版）：被控端的选项（开机自动启动、结束远程后锁屏、允许远程终端……）、控制码和配对码的更换、忘掉配对过的设备。
//   以前这些都在托盘菜单里；
// * 服务器：连接状态、地址和证书指纹（桌面版可以改）；
// * 更新（桌面版，有更新源的构建才有）；
// * 关于：版本、GitHub 仓库、配置文件、快捷键、卸载（macOS）、退出 Rete。
import { BUILD_PROFILE } from "virtual:rete-module-routes";
import { lazy, Suspense, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, toProblem, type HostState, type PrivacyChange, type Problem, type Relay, type ServerConfig, type UpdateChannel, type UpdateStatus } from "../lib/api";
import { hostAction, trackAppearanceSave } from "../lib/actions";
import { selectLanguage, t, useLang, useT, type Lang, type MsgKey } from "../lib/i18n";
import { fetchManagementTrustReport } from "../lib/management-trust";
import { problemText, updateProblemText } from "../lib/messages";
import { localImage } from "../lib/local-image";
import { OS } from "../lib/platform";
import { relayReview } from "../lib/relay-trust-review";
import { isTcp443Address, normalizeFingerprint, validRelayPin, validServer } from "../lib/server-config";
import { tailscaleCapabilities } from "../lib/tailscale-platform";
import { serverStatus, store, useStore, type SettingsSection } from "../lib/store";
import { THEMES, setThemePref, useResolvedTheme, useThemePref, type ThemePref } from "../lib/theme";
import {
  IconArrowLeft,
  IconBolt,
  IconCheck,
  IconContrast,
  IconCopy,
  IconCpu,
  IconDownload,
  IconImage,
  IconInfo,
  IconLogOut,
  IconMonitor,
  IconMoon,
  IconPointer,
  IconRefresh,
  IconServer,
  IconSettings,
  IconShieldOff,
  IconSun,
  IconTrash,
  IconWarn,
} from "./Icons";
import { AppLockContext } from "./AppLockBoundary";
import { LocalToolSettings } from "./LocalToolSettings";
import { LockOnEndSetting } from "./LockOnEndSetting";
import { useLocalToolEnabled } from "../modules/local-tools";
import { Logo } from "./Logo";
import { MacPermissionCheck } from "./MacPermissionCheck";
import { OfflineNotices } from "./OfflineNotices";
import { PairingCode } from "./PairingCode";
import { PrivateRelayCheck } from "./PrivateRelayCheck";
import { RelayDiagnostics, RelayDraftHint } from "./RelayDiagnostics";
import { RelayTrustReview } from "./RelayTrustReview";
import { ToolbarPositionPicker } from "./SessionToolbar";
import { TailAddressDraft } from "./TailAddressDraft";
import { TailscaleAccounts } from "./TailscaleAccounts";
import { TailscalePicker } from "./TailscalePicker";
import { TailscalePlatformStatus } from "./TailscalePlatformStatus";
import { ToolbarPreferencesRows, toolbarPositionHint, toolbarPreferencesAvailable } from "./ToolbarPreferences";
import { VaultSettings } from "./VaultSettings";
import { RoutePreference } from "./Route";
import { WallpaperPicker } from "./Wallpaper";
import { AppearanceControls, REDESIGN_APPEARANCE_ENABLED } from "./appearanceControls";
import "./reteSettings.css";
import { WindowsLocalReadinessPanel } from "./WindowsLocalReadiness";
import { GlassSelect, LiquidChoices, useGlassNav } from "./LiquidGlass";
import { moduleText } from "../lib/module-i18n";
import { appInfoView, MISSING_ATTRIBUTION } from "../lib/app-info";
import { entitlementView } from "../lib/entitlement";
import { moduleUiRegistration, paidProductDisplay } from "../modules/ui-registry";
import { ModuleCatalogView } from "./ModuleCatalogView";
const otpPolicy = typeof __RETE_OTP_POLICY__ === "undefined" ? null : __RETE_OTP_POLICY__;
const LocalSnippets = import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1" ? lazy(() => import("./LocalSnippets")) : null;
const SettingsBackup = import.meta.env.RETE_DESKTOP === true && import.meta.env.VITE_RETE_BACKUP === "1"
  ? lazy(() => import("./SettingsBackup").then(({ SettingsBackup }) => ({ default: SettingsBackup })))
  : null;
const OtpPolicyStatus = import.meta.env.RETE_DESKTOP && otpPolicy ? lazy(() => import("./OtpPolicyStatus")) : null;
const PrivateViewerEntry = import.meta.env.RETE_DESKTOP
  ? null
  : lazy(() => import("./PrivateViewerEntry").then(({ PrivateViewerEntry }) => ({ default: PrivateViewerEntry })));
const SECTIONS: { id: SettingsSection; label: MsgKey | "Tailscale" | "modules" | "otp"; icon: typeof IconSettings }[] = [
  { id: "general", label: "settings.general", icon: IconSettings },
  { id: "modules", label: "modules", icon: IconSettings },
  { id: "otp", label: "otp", icon: IconServer },
  { id: "host", label: "settings.host", icon: IconMonitor },
  { id: "server", label: "settings.server", icon: IconServer },
  { id: "tailscale", label: "Tailscale", icon: IconServer },
  { id: "updates", label: "settings.updates", icon: IconDownload },
  { id: "about", label: "settings.about", icon: IconInfo },
];
const RETE_SETTINGS_REDESIGN = import.meta.env.VITE_RETE_REDESIGN === "1";
export function SettingsView() {
  const t = useT();
  const lang = useLang();
  const current = useStore((s) => s.settingsSection);
  const host = useStore((s) => s.host);
  const update = useStore((s) => s.update);
  const hasHost = !!api.host && !!host?.available;
  const hasUpdates = !!api.updates && !!update?.enabled;
  const shown = SECTIONS.filter((s) => {
    if (s.id === "host") return hasHost;
    if (s.id === "updates") return hasUpdates;
    if (s.id === "tailscale") return RETE_SETTINGS_REDESIGN && api.kind === "desktop" && !!api.serverSettings?.tailscalePeers;
    if (s.id === "modules") return RETE_SETTINGS_REDESIGN;
    if (s.id === "otp") return RETE_SETTINGS_REDESIGN && api.kind === "desktop" && !!OtpPolicyStatus && !!otpPolicy;
    return true;
  });
  // 这一部分没有了（例如网页版没有本机）：显示第一部分
  const section = shown.some((s) => s.id === current) ? current : "general";
  const nav = useGlassNav(section);
  useEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>(".active");
    if (document.activeElement === document.body) active?.focus({ preventScroll: true });
    active?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [section, nav]);

  // Esc 回到原来的页面（正在输入、弹出层或对话框开着时不算）
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = document.activeElement;
      if (e.isComposing || e.keyCode === 229 || el instanceof HTMLTextAreaElement) return;
      if (el instanceof HTMLInputElement && !["checkbox", "radio"].includes(el.type)) return;
      if (document.querySelector("dialog[open], .popover")) return;
      store.closeSettings();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  return (
    <div className={`settings${RETE_SETTINGS_REDESIGN ? " rete-settings-redesign rete-next" : ""}`}>
      <nav className="settings-nav glass-panel" ref={nav} aria-label={t("settings.title")}>
        <button className="settings-back" aria-label={t("settings.back")} onClick={store.closeSettings}>
          <IconArrowLeft size={16} />
          <span>{t("settings.back")}</span>
        </button>
        <div className="settings-nav-title">{t("settings.title")}</div>
        {shown.map((s) => (
          <button
            key={s.id}
            className={`nav-item ${section === s.id ? "active" : ""}`}
            aria-current={section === s.id ? "page" : undefined}
            onClick={() => store.setSettingsSection(s.id)}
          >
            <s.icon size={19} />
            <span>
              {s.label === "Tailscale"
                ? "Tailscale"
                : s.label === "modules"
                  ? lang === "ko" ? "모듈" : "Modules"
                  : s.label === "otp"
                    ? lang === "ko" ? "OTP 관리" : "Manage OTP"
                    : t(s.label)}
            </span>
            {s.id === "updates" && update?.state === "available" && <span className="nav-dot" />}
          </button>
        ))}
      </nav>
      <div className="settings-body" key={section}>
        <div className="settings-page">
          {section === "general" && <GeneralPage />}
          {section === "modules" && <ModuleCatalogView lang={lang} />}
          {section === "otp" && OtpPolicyStatus && otpPolicy && (
            <>
              <h2 className="settings-heading">{lang === "ko" ? "OTP 관리" : "Manage OTP"}</h2>
              <Group>
                <Suspense fallback={null}>
                  <OtpPolicyStatus lang={lang} policy={otpPolicy} />
                </Suspense>
              </Group>
            </>
          )}
          {section === "host" && host && <HostPage host={host} />}
          {section === "server" && <ServerPage />}
          {section === "tailscale" && <TailscalePage />}
          {section === "updates" && update && <UpdatesPage u={update} />}
          {section === "about" && <AboutPage />}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── 通用的小部件 ─────────────────────────

function Group({ title, children, foot }: { title?: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <section className="group">
      {title && <h2 className="group-title">{title}</h2>}
      <div className="rows">{children}</div>
      {foot && <div className="group-foot">{foot}</div>}
    </section>
  );
}

function Row({ title, desc, children, stack }: { title: ReactNode; desc?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={`row ${stack ? "stack" : ""}`}>
      <div className="row-text">
        <div className="row-title">{title}</div>
        {desc && <div className="row-desc">{desc}</div>}
      </div>
      {children && <div className="row-control">{children}</div>}
    </div>
  );
}

/**
 * 一个开关。改了之后先显示新的值，等 Rust 那边改好了（状态跟着变）再以它为准；一直没变（没改成）就过一会儿退回去
 */
export function ToggleRow({
  title,
  desc,
  checked,
  disabled,
  waitForHost = false,
  onChange,
  children,
}: {
  title: string;
  desc?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  /** 权限设置不能在被控服务确认前显示为已生效。 */
  waitForHost?: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [pending, setPending] = useState<boolean | null>(null);
  useEffect(() => {
    if (pending !== null && checked === pending) setPending(null);
  }, [checked, pending]);
  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => setPending(null), 5000);
    return () => clearTimeout(timer);
  }, [pending]);
  return (
    <div className={`row ${disabled ? "disabled" : ""}`}>
      <div className="row-text">
        <label className="row-title" htmlFor={id}>
          {title}
        </label>
        {desc && <div className="row-desc" id={`${id}-hint`}>{desc}</div>}
        {children}
      </div>
      <div className="row-control">
        <input
          id={id}
          type="checkbox"
          {...{ switch: "" }}
          role="switch"
          aria-describedby={desc ? `${id}-hint` : undefined}
          className="switch"
          checked={waitForHost ? checked : pending ?? checked}
          disabled={disabled || (waitForHost && pending !== null)}
          onChange={(e) => {
            setPending(e.target.checked);
            onChange(e.target.checked);
          }}
        />
      </div>
    </div>
  );
}

/** 复制一段文字，复制好了显示一会儿"已复制" */
function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <button
      className={`ghost-btn small ${done ? "done" : ""}`}
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => setDone(true),
          () => {},
        )
      }
    >
      {done ? <IconCheck size={14} /> : <IconCopy size={14} />}
      <span>{t(done ? "common.copied" : "common.copy")}</span>
    </button>
  );
}

function GeneralPage() {
  const snippetsEnabled = useLocalToolEnabled("ui.snippets");
  const backupEnabled = useLocalToolEnabled("ui.backup");
  const t = useT();
  const lang = useLang();
  const [languageSaveFailed, setLanguageSaveFailed] = useState(false);
  const [languageSaving, setLanguageSaving] = useState(false);
  const app = useStore((s) => s.app);
  const playRemoteSound = useStore((s) => s.playRemoteSound);
  const soundSaveFailed = useStore((s) => s.soundSaveFailed);
  const web = api.kind === "web";

  async function changeLanguage(next: Lang) {
    if (languageSaving) return;
    setLanguageSaving(true);
    const saved = await selectLanguage(next, api);
    setLanguageSaveFailed(!saved);
    setLanguageSaving(false);
  }

  return (
    <>
      <h1 className="page-title">{t("settings.general")}</h1>
      <AppLockSettings />
      <Group title={t("settings.appearance")}>
        <div className="row stack">
          <ThemePicker />
        </div>
        <WallpaperPicker />
        {REDESIGN_APPEARANCE_ENABLED && <AppearanceControls />}
      </Group>
      <Group title={moduleText("module.surface.title", lang)}>
        <BrandingProductRow />
      </Group>
      <Group title={t("settings.preferences")}>
        <Row title={t("settings.language")}
          desc={languageSaveFailed && <span role="alert">{t("settings.languageSaveFailed")}</span>}>
          <GlassSelect
            aria-label={t("settings.language")}
            value={lang}
            disabled={languageSaving}
            onChange={(event) => void changeLanguage(event.currentTarget.value === "ko" ? "ko" : "en")}
          >
            <option value="en" lang="en">English</option>
            <option value="ko" lang="ko">한국어</option>
          </GlassSelect>
          {languageSaveFailed && (
            <button
              type="button"
              className="ghost-btn small"
              data-testid="language-save-retry"
              disabled={languageSaving}
              onClick={() => void changeLanguage(lang)}
            >
              {t("settings.languageSaveRetry")}
            </button>
          )}
        </Row>
        <Row title={t("toolbar.position")} desc={
          import.meta.env.VITE_RETE_TOOLBAR === "1" && toolbarPreferencesAvailable(api.kind)
            ? toolbarPositionHint(lang)
            : t("toolbar.hint")
        }>
          <ToolbarPositionPicker />
        </Row>
        {import.meta.env.VITE_RETE_TOOLBAR === "1" && <ToolbarPreferencesRows platform={api.kind} lang={lang} />}
        <LocalToolSettings lang={lang} />
        {SettingsBackup && backupEnabled && (
          <Suspense fallback={null}><SettingsBackup lang={lang} /></Suspense>
        )}
        {!web && OtpPolicyStatus && otpPolicy && (
          <Suspense fallback={null}>
            <OtpPolicyStatus lang={lang} policy={otpPolicy} />
          </Suspense>
        )}
        <ToggleRow
          title={t("settings.playRemoteSound")}
          desc={soundSaveFailed ? <span role="alert">{t("settings.soundSaveFailed")}</span> : t("settings.playRemoteSoundHint")}
          checked={playRemoteSound}
          onChange={store.setPlayRemoteSound}
        />
        <Row title={t("settings.name")} desc={t(web ? "settings.nameHintWeb" : "settings.nameHint")}>
          <span className="row-value" title={app?.hostname}>
            {app?.hostname || t("common.thisComputer")}
          </span>
        </Row>
      </Group>
      {!web && <VaultSettings />}
      {LocalSnippets && snippetsEnabled && <Suspense fallback={null}><LocalSnippets /></Suspense>}
    </>
  );
}

function idleDuration(ms: number, ko: boolean): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return ko ? `${seconds}초` : `${seconds} sec`;
  if (seconds === 0) return ko ? `${minutes}분` : `${minutes} min`;
  return ko ? `${minutes}분 ${seconds}초` : `${minutes} min ${seconds} sec`;
}

/** 앱 잠금: 조직 정책으로 관리되므로 여기서는 끄거나 바꿀 수 없고, 지금 잠그거나 해제를 확인만 한다. */
function AppLockSettings() {
  const lang = useLang();
  const controller = useContext(AppLockContext);
  if (!controller) return null;
  const snapshot = controller.getSnapshot();
  const idleMs = snapshot?.phase === "open" ? snapshot.idleMs : null;
  const ko = lang === "ko";
  const idle = idleMs != null ? idleDuration(idleMs, ko) : null;
  const status = idle
    ? ko ? `유휴 시간 ${idle} 후 자동으로 잠깁니다.` : `Locks automatically after ${idle} of inactivity.`
    : ko ? "지금은 잠금 상태입니다." : "The app is locked right now.";
  return (
    <Group title={ko ? "앱 잠금" : "App lock"}>
      <Row
        title={ko ? "자동 잠금" : "Auto-lock"}
        desc={
          <>
            <span>{status}</span>
            <span className="block">
              {ko
                ? "조직 정책으로 관리되는 잠금이므로 여기서는 끌 수 없습니다."
                : "This lock is managed by policy and cannot be disabled here."}
            </span>
          </>
        }
      >
        <div className="form-actions" style={{ flexWrap: "wrap" }}>
          <button
            type="button"
            className="ghost-btn small"
            data-testid="settings-lock"
            onClick={(event) => {
              if (!event.isTrusted) return;
              controller.hide();
            }}
          >
            {ko ? "지금 잠그기" : "Lock now"}
          </button>
          <button
            type="button"
            className="ghost-btn small"
            data-testid="settings-unlock"
            onClick={(event) => {
              if (!event.isTrusted) return;
              controller.hide();
              void controller.unlock();
            }}
          >
            {ko ? "잠금 해제 확인" : "Verify unlock"}
          </button>
        </div>
      </Row>
    </Group>
  );
}

/** M0-25 paid product boundary: derived from the generated ui.branding manifest and shown even while disabled. */
function BrandingProductRow() {
  const lang = useLang();
  const info = paidProductDisplay();
  const app = useStore((s) => s.app);
  const entitlement = entitlementView(app);
  const registration = moduleUiRegistration("ui.branding");
  if (!registration) return null;
  return (
    <Row
      title={<span className="row-title-icon" data-module-id={registration.module}>{moduleText("module.ui_branding.title", lang)}</span>}
      desc={
        <>
          {moduleText("module.ui_branding.description", lang)}
          <span
            className="block"
            role="status"
            data-entitlement-state={entitlement.state}
            data-theme-selection={entitlement.theme}
            data-theme-fallback-reason={entitlement.fallbackReason ?? undefined}
          >
            {moduleText(entitlement.statusKey, lang)}
          </span>
        </>
      }
    >
      <span
        className={`badge ${entitlement.defaultTheme ? "warn" : ""}`}
        data-paid-product={info.module}
        data-entitlement={info.entitlement}
        data-entitlement-state={entitlement.state}
      >
        {moduleText("module.paid.badge", lang)}
      </span>
    </Row>
  );
}

const THEME_ICONS: Record<ThemePref, typeof IconSun> = { system: IconContrast, light: IconSun, dark: IconMoon };

/** 外观：三个选项，每个带一小块预览。跟随系统时写出系统现在是什么 */
function ThemePicker() {
  const t = useT();
  const pref = useThemePref();
  const resolved = useResolvedTheme();
  const [failed, setFailed] = useState<ThemePref | null>(null);
  const choose = (p: ThemePref, origin: HTMLElement) => {
    // 保存不依赖下一帧的过渡动画：用户切换后可能马上关窗。
    trackAppearanceSave(api.setTheme(p).then(() => setFailed(null), () => setFailed(p)));
    const apply = () => setThemePref(p);
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return apply();
    const box = origin.getBoundingClientRect();
    document.documentElement.style.setProperty("--theme-origin", `${box.x + box.width / 2}px ${box.y + box.height / 2}px`);
    // 快速连续切换会跳过上一次动画，此时 ready 会被拒绝。
    void document.startViewTransition(apply).ready.catch(() => {});
  };
  return (
    <div className="theme-picker">
      <div className="theme-options" role="radiogroup" aria-label={t("settings.appearance")}>
        {THEMES.map((p) => {
          const Icon = THEME_ICONS[p];
          return (
            <label key={p} className={`theme-option ${pref === p ? "active" : ""}`}>
              <input type="radio" className="visually-hidden" name="theme" value={p} checked={pref === p}
                onChange={(e) => choose(p, e.currentTarget.parentElement!)} />
              <span className={`theme-preview ${p}`} aria-hidden>
                <span className="tp-bar" />
                <span className="tp-card" />
                <span className="tp-card" />
              </span>
              <span className="theme-label">
                <Icon size={15} />
                {t(`theme.${p}`)}
              </span>
            </label>
          );
        })}
      </div>
      {pref === "system" && <div className="row-desc">{t(`theme.systemNow.${resolved}`)}</div>}
      {failed === pref && <div className="field-error" role="alert">{t("theme.saveFailed")}</div>}
    </div>
  );
}

// ───────────────────────── 本机 ─────────────────────────

/** 主页权限抽屉和设置页都必须等服务确认后才显示新权限。 */
export function AccessToggle({ viewOnly }: { viewOnly: boolean }) {
  const t = useT();
  return (
    <ToggleRow
      title={t("host.viewOnly")}
      desc={t("host.viewOnlyHint")}
      checked={viewOnly}
      waitForHost
      onChange={(on) => hostAction({ cmd: "setViewOnly", on })}
    />
  );
}

function HostPage({ host }: { host: HostState }) {
  const t = useT();
  const lang = useLang();
  const awdl = host.pauseAwdl;
  const autostart = host.autostart;
  const waylandHint = useId();
  const running = host.runtime === "running";
  const localHost = api.host;
  const checkMacPermissions = localHost?.checkMacPermissions;
  const checkWindowsLocalReadiness = localHost?.checkWindowsLocalReadiness;
  // macOS 的登录项也能在系统设置里改。只在进入本页、切回本页时查，不在后台轮询。
  useEffect(() => {
    if (OS !== "mac") return;
    const refresh = () => hostAction({ cmd: "refreshAutostart" });
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const autostartTitle = OS === "win" && !host.userInstall ? t("autostart.service") : t("autostart.user");
  const autostartHint =
    autostart?.note === "notInstalled"
      ? t("autostart.notInstalled")
      : autostart?.note === "needsApproval"
        ? t("autostart.needsApproval")
        : OS === "mac"
          ? t("autostart.macHint")
          : t(host.userInstall ? "autostart.userHint" : "autostart.serviceHint");
  return (
    <>
      <h1 className="page-title">{t("settings.host")}</h1>
      {host.userInstall && (
        <div className="alert">
          <IconInfo size={16} />
          <span className="alert-text">{t("settings.userInstall")}</span>
        </div>
      )}
      {autostart && (
        <Group title={t("settings.startup")}>
          <ToggleRow
            title={autostartTitle}
            desc={autostartHint}
            checked={autostart.on}
            disabled={!autostart.enabled}
            onChange={(on) => hostAction({ cmd: "setAutostart", on })}
          />
        </Group>
      )}
      {(host.viewOnly != null || host.lockOnEnd !== null || host.remoteTerminal !== null || host.waylandMode || host.usbKeyboardMouse != null || host.virtualDisplayGpu != null || host.preventSleep !== null || awdl) && (
        <Group title={t("settings.remote")}>
          {host.viewOnly != null && <AccessToggle viewOnly={host.viewOnly} />}
          {host.lockOnEnd !== null && (
            <LockOnEndSetting
              checked={host.lockOnEnd}
              rule={host.lockOnEndRule}
              lang={lang}
              onChange={(on) => hostAction({ cmd: "setLockOnEnd", on })}
            />
          )}
          {host.remoteTerminal !== null && (
            <ToggleRow
              title={t("remoteTerminal.title")}
              desc={t(host.viewOnly ? "remoteTerminal.viewOnly" : "remoteTerminal.hint")}
              checked={!host.viewOnly && host.remoteTerminal}
              disabled={!!host.viewOnly}
              onChange={(on) => hostAction({ cmd: "setRemoteTerminal", on })}
            />
          )}
          {host.waylandMode && (
            <Row title={t("wayland.title")} desc={<span id={waylandHint}>{t("wayland.hint")}</span>} stack>
              <div className="segmented wrap" role="group" aria-label={t("wayland.title")} aria-describedby={waylandHint}>
                {(["portal", "remember", "wlr"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={host.waylandMode === mode ? "active" : ""}
                    aria-pressed={host.waylandMode === mode}
                    onClick={() => hostAction({ cmd: "setWaylandMode", mode })}
                  >
                    {t(`wayland.${mode}`)}
                  </button>
                ))}
              </div>
            </Row>
          )}
          {host.usbKeyboardMouse != null && (
            <ToggleRow
              title={t("usbKeyboardMouse.title")}
              desc={t("usbKeyboardMouse.hint")}
              checked={host.usbKeyboardMouse}
              waitForHost
              onChange={(on) => hostAction({ cmd: "setUsbKeyboardMouse", on })}
            />
          )}
          {host.virtualDisplayGpu != null && <VirtualDisplayGpuRow value={host.virtualDisplayGpu} />}
          {host.preventSleep !== null && (
            <ToggleRow
              title={t("preventSleep.title")}
              desc={t("preventSleep.hint")}
              checked={host.preventSleep}
              onChange={(on) => hostAction({ cmd: "setPreventSleep", on })}
            />
          )}
          {awdl && (
            <ToggleRow
              title={t("pauseAwdl.title")}
              desc={t("pauseAwdl.hint")}
              checked={awdl.on}
              disabled={awdl.busy}
              onChange={(on) => hostAction({ cmd: "setPauseAwdl", on })}
            >
              {awdl.busy ? (
                <div className="row-status">
                  <span className="spinner tiny" />
                  {t("pauseAwdl.busy")}
                </div>
              ) : awdl.problem ? (
                <div className="row-status warn">
                  <IconWarn size={14} />
                  {t(`pauseAwdl.${awdl.problem}`)}
                  <button className="text-btn" onClick={() => hostAction({ cmd: "repairAwdl" })}>
                    {t("pauseAwdl.repair")}
                  </button>
                </div>
              ) : (
                awdl.paused && <div className="row-status good">{t("pauseAwdl.paused")}</div>
              )}
            </ToggleRow>
          )}
        </Group>
      )}

      {OS === "win" && api.kind === "desktop" && BUILD_PROFILE === "full" && host.available &&
        typeof checkWindowsLocalReadiness === "function" && (
          <WindowsLocalReadinessPanel check={() => checkWindowsLocalReadiness.call(localHost)} />
        )}
      {OS === "mac" && host.available && running && typeof checkMacPermissions === "function" && (
        <MacPermissionCheck
          check={() => checkMacPermissions.call(localHost)}
          viewOnly={host.viewOnly === true}
          onReview={localHost && typeof localHost.run === "function"
            ? (pane) => localHost.run({
                cmd: "openPermission",
                pane: pane === "input" ? "reviewInput" : "reviewScreen",
              })
            : undefined}
        />
      )}
      {host.privacySettings && (
        <PrivacyGroup
          value={host.privacySettings}
          vdd={host.virtualDisplayGpu != null}
          usbEnabled={host.usbKeyboardMouse !== false}
        />
      )}

      {running && (
        <Group title={t("settings.security")}>
          <Row title={t("host.code")} desc={t("security.codeHint")}>
            {host.code && <span className="row-value mono">{`${host.code.slice(0, 3)} ${host.code.slice(3)}`}</span>}
            <button className="ghost-btn small" disabled={!host.code} onClick={() => store.setConfirm({ kind: "newCode" })}>
              <IconRefresh size={14} />
              {t("common.change")}
            </button>
          </Row>
          <Row title={t("host.pairing")} desc={t("security.pairingHint")}>
            {host.pairing && !host.pairingLocked && <PairingCode value={host.pairing} />}
            <button className="ghost-btn small" onClick={() => hostAction({ cmd: "newPairing" })}>
              <IconRefresh size={14} />
              {t("common.change")}
            </button>
          </Row>
          <Row
            title={t("security.paired")}
            desc={host.paired > 0 ? t("security.pairedCount", { n: host.paired }) : t("security.pairedNone")}
          >
            <button
              className="danger-ghost small"
              disabled={host.paired === 0}
              onClick={() => store.setConfirm({ kind: "forgetPaired", n: host.paired })}
            >
              {t("security.forget")}
            </button>
          </Row>
        </Group>
      )}
    </>
  );
}

/** WebView 在当前用户下解码、缩小并去掉元数据。只把 RGBA8 PNG 交给被控端，不传路径。 */
async function privacyImage(file: File): Promise<string> {
  const png = await localImage(file, "image/png");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(png);
  });
}

const PRIVACY_POLICIES = [
  ["disabled", IconShieldOff], ["manual", IconPointer], ["automatic", IconBolt],
] as const;

function PrivacyGroup({ value, vdd, usbEnabled }: {
  value: NonNullable<HostState["privacySettings"]>;
  vdd: boolean;
  usbEnabled: boolean;
}) {
  const t = useT();
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const [message, setMessage] = useState<MsgKey | null>(null);
  const busy = reading || pending !== null;
  const showMethod = value.saver != null && value.policy !== "disabled";
  useEffect(() => {
    if (pending === null) return;
    if (value.revision !== pending) {
      setPending(null);
      setMessage(value.failed ? "privacySettings.saveFailed" : "privacySettings.saved");
      return;
    }
    const timer = window.setTimeout(() => {
      setPending(null);
      setMessage("privacySettings.saveFailed");
    }, 15000);
    return () => clearTimeout(timer);
  }, [pending, value.revision, value.failed]);
  const save = (change: PrivacyChange) => {
    setMessage(null);
    setPending(value.revision);
    void api.host!.run({ cmd: "setPrivacySettings", change }).catch(() => {
      setPending(null);
      setMessage("privacySettings.saveFailed");
    });
  };
  const choose = async (file: File) => {
    setReading(true);
    setMessage(null);
    try {
      save({ image: await privacyImage(file) });
    } catch {
      setMessage("privacySettings.invalid");
    } finally {
      setReading(false);
    }
  };
  if (value.policy == null && !showMethod) return null;
  const status = busy ? t("privacySettings.saving") : message ? t(message) : showMethod && t("privacySettings.next");
  return (
    <Group title={t("privacy.toggle")} foot={status && <span role="status">{status}</span>}>
      {value.policy != null && (
        <div className="row stack privacy-options">
          <div className="row-desc" id={`${id}-policy-hint`}>{t("privacySettings.policyHint")}</div>
          <LiquidChoices count={PRIVACY_POLICIES.length} index={PRIVACY_POLICIES.findIndex(([policy]) => value.policy === policy)}
            aria-label={t("privacy.toggle")} aria-describedby={`${id}-policy-hint`} aria-busy={busy}>
            {PRIVACY_POLICIES.map(([policy, Icon]) => (
              <label key={policy} htmlFor={`${id}-${policy}`}>
                <input
                  id={`${id}-${policy}`} type="radio" name="privacy_policy" value={policy}
                  checked={value.policy === policy} aria-disabled={busy}
                  aria-describedby={policy === value.policy && policy !== "disabled" ? `${id}-policy-detail` : undefined}
                  onChange={() => { if (!busy) save({ policy }); }}
                />
                <span><Icon size={17} />{t(`privacySettings.${policy}`)}</span>
              </label>
            ))}
          </LiquidChoices>
          {value.policy !== "disabled" && (
            <div className="row-desc" id={`${id}-policy-detail`}>{t(`privacySettings.${value.policy}Hint`)}</div>
          )}
        </div>
      )}
      {showMethod && (
        <div className="row stack privacy-options">
          <div className="row-title" id={`${id}-method`}>{t("privacySettings.title")}</div>
          <LiquidChoices count={2} index={value.saver ? 0 : 1} aria-labelledby={`${id}-method`}
            aria-describedby={`${id}-hint`} aria-busy={busy}>
            {[true, false].map((saver) => (
              <label key={String(saver)} htmlFor={`${id}-${saver}`}>
                <input
                  id={`${id}-${saver}`} type="radio" name="privacy_saver" value={String(saver)} checked={value.saver === saver}
                  aria-disabled={busy} onChange={() => { if (!busy) save({ saver }); }}
                />
                <span>
                  {saver ? <IconImage size={17} /> : <IconMonitor size={17} />}
                  {t(saver ? "privacySettings.saver" : "privacySettings.isolate")}
                </span>
              </label>
            ))}
          </LiquidChoices>
          <div className="row-desc" id={`${id}-hint`}>
            {t(value.saver ? "privacySettings.saverHint" : vdd ? "privacySettings.isolateHint" : "privacySettings.noDriver")}
          </div>
        </div>
      )}
      {showMethod && value.saver && value.saverUsb != null && (
        <div className={`row ${usbEnabled ? "" : "disabled"}`}>
          <div className="row-text">
            <label className="row-title" htmlFor={`${id}-saver-usb`}>{t("privacySettings.saverUsb")}</label>
            <div className="row-desc" id={`${id}-usb-hint`}>
              {t(usbEnabled ? "privacySettings.saverUsbHint" : "privacySettings.saverUsbDisabled")}
            </div>
          </div>
          <input
            id={`${id}-saver-usb`} type="checkbox" name="privacy_saver_usb" className="switch" role="switch"
            checked={value.saverUsb} aria-describedby={`${id}-usb-hint`}
            disabled={!usbEnabled} aria-disabled={busy || !usbEnabled}
            onChange={(e) => { if (!busy) save({ saverUsb: e.target.checked }); }}
          />
        </div>
      )}
      {showMethod && value.saver && (
        <Row title={t(value.image ? "privacySettings.custom" : "privacySettings.black")}>
          <input
            ref={picker} hidden type="file" accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void choose(file);
            }}
          />
          <button type="button" className="ghost-btn small" disabled={busy} onClick={() => picker.current?.click()}>
            <IconImage size={15} />{t("privacySettings.choose")}
          </button>
          {value.image && (
            <button type="button" className="ghost-btn small" disabled={busy} onClick={() => save({ image: null })}>
              {t("privacySettings.clear")}
            </button>
          )}
        </Row>
      )}
    </Group>
  );
}

/** 选项来自本机 DXGI，已保存的值以被控端回报的为准（为所有用户安装时由服务写配置）。 */
function VirtualDisplayGpuRow({ value }: { value: string }) {
  const t = useT();
  const id = useId();
  const [list, setList] = useState<string[] | "failed" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const saving = useRef<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (list !== null) return;
    let current = true;
    void api.host!.virtualDisplayGpus().then(
      (names) => {
        if (current) setList(names);
      },
      () => {
        if (current) setList("failed");
      },
    );
    return () => {
      current = false;
    };
  }, [list]);

  // 方向键连续选择时不禁用下拉框（会丢焦点）。上次保存确认后只发最后一次选择。
  useEffect(() => {
    if (pending === null) return;
    if (saving.current === value) saving.current = null;
    if (saving.current === null) {
      if (pending === value) {
        setPending(null);
        return;
      }
      saving.current = pending;
      hostAction({ cmd: "setVirtualDisplayGpu", gpu: pending });
    }
    const timer = window.setTimeout(() => {
      saving.current = null;
      setPending(null);
      setSaveFailed(true);
    }, 5000);
    return () => clearTimeout(timer);
  }, [pending, value]);

  // 手写配置可能大小写不同；显卡拔掉时也保留原选择，不能误显示为“自动”。
  const names = Array.isArray(list) ? list : [];
  const selected = pending ?? value;
  const key = selected.trim().toLowerCase();
  const match = ["", "default", ...names].find((name) => name.trim().toLowerCase() === key);
  let warning: MsgKey | null = null;
  if (saveFailed) warning = "displayGpu.saveFailed";
  else if (list === "failed") warning = "displayGpu.loadFailed";
  else if (list && match === undefined) warning = "displayGpu.missing";
  return (
    <div className="row stack">
      <div className="row-text">
        <label className="row-title" htmlFor={id}>
          {t("displayGpu.title")}
        </label>
        <div className="row-desc" id={`${id}-hint`}>
          {t("displayGpu.hint")}
        </div>
        <div id={`${id}-status`} role="status">
          {warning && (
            <div className="row-status warn">
              <IconWarn size={14} />
              {t(warning)}
            </div>
          )}
        </div>
      </div>
      <div className="row-control">
        <GlassSelect
          icon={IconCpu}
          id={id}
          name="virtual_display_gpu"
          aria-describedby={`${id}-hint ${id}-status`}
          value={match ?? selected}
          disabled={list === null}
          aria-busy={pending !== null}
          onChange={(e) => {
            setSaveFailed(false);
            setPending(e.target.value);
          }}
        >
          <option value="">{t("displayGpu.auto")}</option>
          <option value="default">{t("displayGpu.default")}</option>
          {match === undefined && <option value={selected} disabled>{selected}</option>}
          {names.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </GlassSelect>
        <button
          type="button"
          className="icon-btn refresh-gpu"
          aria-label={t("displayGpu.refresh")}
          title={t("displayGpu.refresh")}
          disabled={list === null || pending !== null}
          onClick={() => {
            setList(null);
            setSaveFailed(false);
          }}
        >
          {list === null || pending !== null ? <span className="spinner tiny" /> : <IconRefresh size={18} />}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────── 服务器 ─────────────────────────

function TailscalePage() {
  const lang = useLang();
  const app = useStore((s) => s.app);
  const draftBusy = useStore((s) => s.draft.busy);
  const serverCount = useStore((s) => s.servers.length);
  const ko = lang === "ko";
  const tailscaleAvailable = !!app && !!api.serverSettings?.tailscalePeers;
  const [accountEpoch, setAccountEpoch] = useState(0);
  const settings = api.kind === "desktop" ? api.serverSettings : undefined;
  const tailscalePeers = settings?.tailscalePeers;
  const tailscale = tailscaleCapabilities({
    desktopBuild: import.meta.env.RETE_DESKTOP === true,
    apiKind: api.kind,
    platform: typeof navigator !== "undefined" ? navigator.platform : "",
    hasLookup: !!(settings && tailscalePeers),
  });
  return (
    <>
      <h1 className="page-title">Tailscale</h1>
      {tailscale.accounts && <TailscaleAccounts lang={lang} onChanged={() => setAccountEpoch((n) => n + 1)} />}
      {tailscale.platformStatus && settings && tailscalePeers && (
        <TailscalePlatformStatus lang={lang} lookup={() => tailscalePeers.call(settings)} onRefreshed={() => setAccountEpoch((n) => n + 1)} />
      )}
      <h2 className="settings-heading">{ko ? "중계 서버 추가" : "Add relay"}</h2>
      <p className="row-desc">{ko
        ? "‘Tailscale 기기 찾기’에서 Rete 중계 서버가 실행 중인 기기를 선택하세요. 주소를 검토한 후 저장하세요."
        : "In ‘Find Tailscale devices’, choose a machine running the Rete relay server. Review the address, then save."}</p>
      <Group>
        {app && api.serverSettings?.tailscalePeers && !draftBusy && serverCount <= 16 ? (
          <div className="row stack">
            <ServerForm original="" accountEpoch={accountEpoch} onCancel={() => store.setSettingsSection("server")} onSaved={(cfg, select) => {
              store.configureServers(app, cfg, select);
              store.setSettingsSection("server");
            }} />
          </div>
        ) : (
          <p className="hint">{draftBusy
            ? (ko ? "연결 시도가 끝나면 다시 시도하세요." : "Wait for the connection attempt to finish.")
            : !tailscaleAvailable
              ? (ko ? "Tailscale 연동을 사용할 수 없습니다." : "Tailscale integration is unavailable.")
              : (ko ? "서버를 최대 16개까지 추가할 수 있습니다. 계속하려면 서버를 삭제하세요." : "You can add up to 16 servers. Remove a server to continue.")}</p>
        )}
      </Group>
    </>
  );
}

function ServerPage() {
  const t = useT();
  const lang = useLang();
  const web = api.kind === "web";
  const servers = useStore((s) => s.servers);
  const selected = useStore((s) => s.selectedServer);
  const sessions = useStore((s) => s.sessions);
  const busy = useStore((s) => s.draft.busy || s.savingServers);
  const app = useStore((s) => s.app);
  // null：列表；""：添加；其他：编辑该地址。
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <>
      <h1 className="page-title">{t("settings.server")}</h1>
      {web && PrivateViewerEntry && <Suspense fallback={null}><PrivateViewerEntry /></Suspense>}
      <Group
        title={t("server.title")}
        foot={
          <>
            {t("server.hint")}
            <span className="block">{t(web ? "server.webHint" : "server.multiHint")}</span>
          </>
        }
      >
        {app && servers.map((r, index) => {
          const status = serverStatus(r);
          const tone = status === "connected" ? "good" : status === "connecting" ? "warn" : "bad";
          const inUse = sessions.some((s) => s.server === r.server);
          const pinned = index === 0 ? app.pinned : !!r.fingerprint;
          return (
            <Row key={r.server}
              title={index === 0 && api.serverSettings ? t("server.primary") : r.name || t("server.address")}
              desc={<>
                <span className="mono">{r.server}</span>
                {!pinned && <span className="badge warn" title={t("server.unpinnedHint")}>{t("server.unpinned")}</span>}
                {r.problem && <span className="block field-error">{problemText(r.problem)} · {t(r.status.state === "connecting" ? "server.retrying" : "server.retryLater")}</span>}
                <RelayDiagnostics problem={r.problem} lang={lang} web={web} />
                <PrivateRelayCheck address={r.server} lang={lang} web={web} saved problem={status === "connected" ? null : r.problem} />
                {api.serverSettings && inUse && <span className="block">{t("server.inUse")}</span>}
              </>}>
              {r.link && <span className={`status-pill ${tone} ${r.status.state === "connecting" ? "trying" : ""}`}>
                <span className="dot" />{t(`server.short.${status}`)}
              </span>}
              {servers.length > 1 && (r.server === selected
                ? <span className="badge">{t("server.selected")}</span>
                : <button className="ghost-btn small" disabled={busy || editing !== null}
                    onClick={() => store.selectServer(r.server)}>{t("server.select")}</button>)}
              {api.serverSettings && <button className="ghost-btn small" disabled={inUse || busy || editing !== null}
                onClick={() => setEditing(r.server)}>{t("server.edit")}</button>}
            </Row>
          );
        })}
        {app && api.serverSettings && (editing !== null ? (
          <div className="row stack">
            <ServerForm key={editing} original={editing} onCancel={() => setEditing(null)} onSaved={(cfg, select) => {
              store.configureServers(app, cfg, select);
              setEditing(null);
            }} />
          </div>
        ) : (
          <div className="row">
            <button className="ghost-btn small" disabled={busy || servers.length > 16}
              onClick={() => setEditing("")}>{t("server.add")}</button>
          </div>
        ))}
      </Group>
      {web && <ManagementTrustStatus />}
      <Group foot={t("route.apply")}>
        <RoutePreference />
      </Group>
    </>
  );
}

function ManagementTrustStatus() {
  const locale = useLang();
  const text = (key: Parameters<typeof moduleText>[0]) => moduleText(key, locale);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<
    NonNullable<Awaited<ReturnType<typeof fetchManagementTrustReport>>> | "loading" | "unavailable" | "error"
  >("loading");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchManagementTrustReport(signal).then(
      (report) => { if (!signal.aborted) setStatus(report ?? "unavailable"); },
      () => { if (!signal.aborted) setStatus("error"); },
    );
    return () => controller.abort();
  }, [attempt]);

  const refresh = () => {
    setStatus("loading");
    setAttempt((previous) => previous + 1);
  };

  if (typeof status === "string") {
    return (
      <Group title={text("managementTrust.title")}>
        <Row title={<span role="status">{text(`managementTrust.${status}`)}</span>}>
          {status === "error" && (
            <button type="button" className="ghost-btn small" onClick={refresh}>{text("managementTrust.retry")}</button>
          )}
        </Row>
      </Group>
    );
  }

  const { trust, reason } = status;
  const { pin, certificate, block_reason } = trust.organization_registration;
  return (
    <>
      <Group title={text("managementTrust.relayTitle")}>
        <Row title={text("managementTrust.relay")} desc={text(`managementTrust.${trust.relay_pin.status}`)} />
      </Group>
      <Group title={text("managementTrust.organizationTitle")}>
        <Row title={text("managementTrust.organizationPin")} desc={text(
          pin.status === "configured" ? "managementTrust.pin_configured" : "managementTrust.not_configured",
        )} />
        <Row title={text("managementTrust.certificate")} desc={
          <>
            {text(certificate.status === "not_configured" ? "managementTrust.not_configured"
              : `managementTrust.certificate_${certificate.status}`)}
            {reason && (
              <div className="alert warn" role="alert">
                {text(`managementTrust.${reason}`)}{" "}
                {text("managementTrust.confirmWithOrganizationAdmin")}
              </div>
            )}
          </>
        } />
        <Row title={text("managementTrust.registration")} desc={text(`managementTrust.${block_reason}`)}>
          <button type="button" className="ghost-btn small" onClick={refresh}>{text("managementTrust.refresh")}</button>
        </Row>
      </Group>
    </>
  );
}

/** 主服务器和附加服务器共用校验与证书编辑。打开时重新读取首次信任的指纹。 */
function ServerForm({ original, onCancel, onSaved, accountEpoch = 0 }: {
  original: string; onCancel: () => void; onSaved: (cfg: ServerConfig, select?: string) => void; accountEpoch?: number;
}) {
  const t = useT();
  const lang = useLang();
  const settings = api.serverSettings!;
  const tailscalePeers = api.kind === "desktop" ? settings.tailscalePeers : undefined;
  const tailscale = tailscaleCapabilities({
    desktopBuild: import.meta.env.RETE_DESKTOP === true,
    apiKind: api.kind,
    platform: typeof navigator !== "undefined" ? navigator.platform : "",
    hasLookup: !!tailscalePeers,
  });
  const [cfg, setCfg] = useState<ServerConfig | null>(null);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState(false);
  const [address, setAddress] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const busy = useStore((s) => s.savingServers);
  const [error, setError] = useState<Problem | null>(null);
  const addressId = useId();
  const addressInput = useRef<HTMLInputElement>(null);
  const fpId = useId();
  const nameId = useId();

  useEffect(() => {
    let live = true;
    setReviewConfirmed(false);
    settings.get().then(
      (c) => {
        if (!live) return;
        setReviewConfirmed(false);
        const existing = c.relays.find((r) => r.server === original);
        if (original && original !== c.server && !existing) {
          setError({ kind: "failed", detail: t("server.notFound") });
          return;
        }
        setCfg(c);
        setName(existing?.name ?? "");
        setAddress(original);
        setFingerprint(existing?.fingerprint ?? (original === c.server ? c.fingerprint : ""));
      },
      (e) => live && setError(toProblem(e)),
    );
    return () => {
      live = false;
    };
  }, [settings, original, t]);

  if (!cfg) {
    return error ? (
      <div className="alert bad" role="alert">
        <IconWarn size={16} />
        <span className="alert-text">{problemText(error)}</span>
        <button type="button" className="ghost-btn small" onClick={onCancel}>{t("confirm.cancel")}</button>
      </div>
    ) : (
      <div className="loading">
        <span className="spinner tiny" />
      </div>
    );
  }

  const primary = original === cfg.server;
  const previous = primary ? { ...cfg, name: "" } : cfg.relays.find((r) => r.server === original);
  const server = address.trim();
  const duplicate = [cfg, ...cfg.relays].some((r) => r.server !== original && r.server.toLowerCase() === server.toLowerCase());
  const addressOk = validServer(address) && !duplicate;
  const addressError = address.trim() && !addressOk ? `${addressId}-error` : null;
  const fp = normalizeFingerprint(fingerprint);
  const pinRequired = isTcp443Address(address);
  const pinOk = validRelayPin(address, fingerprint);
  const fpInvalid = fp === null || (pinRequired && fp === "");
  const changed = server !== original || fp !== previous?.fingerprint || name.trim() !== previous?.name;
  const isDefault = server === cfg.defaultServer && fp === cfg.defaultFingerprint;
  // 没有固定指纹、还是这个服务器时，给看第一次连接时记住的证书（可以和服务器日志对一下，一键固定）
  const remembered = !fp && server === original ? previous?.remembered : null;
  const review = addressOk ? relayReview(original, previous, server, fp) : null;
  const canSave = addressOk && pinOk && changed && !busy && (!review || reviewConfirmed);

  const changeAddress = (next: string) => {
    if (next.trim() !== server) {
      setReviewConfirmed(false);
      setFingerprint("");
    }
    setAddress(next);
  };

  const save = async (remove = false) => {
    if (store.get().savingServers || (!remove && (!canSave || !validRelayPin(server, fingerprint)))) return;
    store.setSavingServers(true);
    setError(null);
    try {
      if (remove) {
        onSaved(await settings.setRelays(cfg.relays.filter((r) => r.server !== original)));
      } else if (fp !== null && primary) {
        onSaved(await settings.set(server, fp));
      } else if (fp !== null) {
        const entry: Relay = { server, name: name.trim(), fingerprint: fp };
        const list = original ? cfg.relays.map((r) => r.server === original ? entry : r) : [...cfg.relays, entry];
        const select = !original || store.get().selectedServer === original;
        onSaved(await settings.setRelays(list), select ? server : undefined);
      }
    } catch (e) {
      setError(toProblem(e));
    } finally {
      store.setSavingServers(false);
    }
  };

  return (
    <form
      className="form"
      method="post"
      aria-label={t(original ? "server.edit" : "server.add")}
      onSubmit={(e) => {
        e.preventDefault();
        if (!removing) void save();
      }}
    >
      <h3 className="row-title">{t(primary ? "server.primary" : original ? "server.editExtra" : "server.add")}</h3>
      {!primary && <div className="field">
        <label className="field-label" htmlFor={nameId}>{t("server.name")}</label>
        <input id={nameId} name="name" className="text-input" value={name} maxLength={60}
          autoComplete="off" autoFocus disabled={busy} onChange={(e) => setName(e.target.value)} />
      </div>}
      <div className="field">
        <label className="field-label" htmlFor={addressId}>
          {t("server.address")}
        </label>
        <input
          id={addressId}
          ref={addressInput}
          name="server"
          required
          maxLength={512}
          aria-invalid={!!address.trim() && !addressOk}
          aria-describedby={addressError ? `${addressError} ${addressId}-hint` : `${addressId}-hint`}
          className={`text-input mono ${address.trim() && !addressOk ? "invalid" : ""}`}
          value={address}
          placeholder={cfg.defaultServer}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoFocus={primary}
          disabled={busy}
          onChange={(e) => changeAddress(e.target.value)}
        />
        {addressError && <div id={addressError} className="field-error">{t(duplicate ? "server.duplicate" : "server.invalidAddress")}</div>}
        <div id={`${addressId}-hint`} className="relay-draft-description">
          <RelayDraftHint address={address} lang={lang} />
        </div>
        {!removing && <TailAddressDraft
          key={JSON.stringify([original, address])}
          lang={lang}
          busy={busy}
          onApply={changeAddress}
        />}
        {!removing && !busy && tailscalePeers && <TailscalePicker
          key={`${accountEpoch}:${address}`}
          address={address}
          lang={lang}
          capabilities={tailscale}
          lookup={() => tailscalePeers.call(settings)}
          onApply={(next) => {
            changeAddress(next);
            addressInput.current?.focus();
          }}
        />}
        <PrivateRelayCheck address={address} lang={lang} web={false} />
      </div>

      <div className="field">
        <label className="field-label" htmlFor={fpId}>
          <span>
            {t("server.fingerprint")} {!pinRequired && <span className="field-optional">{t("server.optional")}</span>}
          </span>
        </label>
        <textarea
          id={fpId}
          name="fingerprint"
          aria-invalid={fpInvalid}
          aria-describedby={`${fpId}-hint`}
          className={`text-input mono ${fpInvalid ? "invalid" : ""}`}
          rows={2}
          value={fingerprint}
          placeholder={t("server.fingerprintPlaceholder")}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          disabled={busy}
          onChange={(e) => {
            setReviewConfirmed(false);
            setFingerprint(e.target.value);
          }}
          // 指纹里没有换行：回车和地址栏一样是保存
          onKeyDown={(e) => {
            if (!removing && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              void save();
            }
          }}
        />
        {fp === null ? (
          <div id={`${fpId}-hint`} className="field-error">{t("server.invalidFingerprint")}</div>
        ) : pinRequired && fp === "" ? (
          <div id={`${fpId}-hint`} className="field-error">{t("server.fingerprintRequired")}</div>
        ) : (
          <div id={`${fpId}-hint`} className="field-hint">{t(fp ? "server.pinnedHint" : "server.unpinnedEditHint")}</div>
        )}
        {remembered && (
          <div className="remembered">
            <div className="remembered-head">
              <span>{t("server.remembered")}</span>
              <button type="button" className="text-btn" disabled={busy} onClick={() => {
                setReviewConfirmed(false);
                setFingerprint(remembered);
              }}>
                {t("server.pinRemembered")}
              </button>
            </div>
            <div className="mono">{remembered}</div>
          </div>
        )}
      </div>

      {review && <RelayTrustReview kind={review} lang={lang} checked={reviewConfirmed}
        disabled={busy || removing} onChange={setReviewConfirmed} />}
      {primary && <div className="field-hint">{t("server.applyHint")}</div>}
      {removing && <div className="alert warn" role="alert">{t("server.removeHint", { server: original })}</div>}

      {error && (
        <div className="alert bad" role="alert">
          <IconWarn size={16} />
          <span className="alert-text">{problemText(error)}</span>
        </div>
      )}

      <div className="form-actions">
        {primary && !isDefault && (
          <button
            type="button"
            className="text-btn"
            title={t("server.useDefaultHint")}
            disabled={busy}
            onClick={() => {
              setReviewConfirmed(false);
              setAddress(cfg.defaultServer);
              setFingerprint(cfg.defaultFingerprint);
            }}
          >
            {t("server.useDefault")}
          </button>
        )}
        {!primary && original && !removing && <button type="button" className="danger-ghost" disabled={busy}
          onClick={() => {
            setReviewConfirmed(false);
            setRemoving(true);
          }}>{t("server.remove")}</button>}
        <span className="spacer" />
        <button type="button" className="ghost-btn" disabled={busy} onClick={() => removing ? setRemoving(false) : onCancel()}>
          {t("confirm.cancel")}
        </button>
        {removing ? <button type="button" className="danger-btn" disabled={busy}
          onClick={() => void save(true)}>{t("server.remove")}</button> : <button type="submit" className="primary-btn" disabled={!canSave}>
          {busy && <span className="spinner tiny" />}
          {t("server.save")}
        </button>}
      </div>
    </form>
  );
}

// ───────────────────────── 更新 ─────────────────────────

const CHANNELS: UpdateChannel[] = ["stable", "prerelease"];
const GH_PROXY = "https://gh-proxy.org/";

/** 自定义前缀保存后才生效。选中的按钮始终反映实际使用的来源，校验和规范化由 Rust 做。 */
function UpdateProxy({ value, disabled }: { value: string; disabled: boolean }) {
  const t = useT();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const custom = value !== "" && value !== GH_PROXY;
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = disabled || saving;
  useEffect(() => {
    if (invalid) input.current?.focus();
  }, [invalid]);

  async function save(prefix: string) {
    setSaving(true);
    try {
      await api.updates!.setProxy(prefix);
      setEditing(false);
      setInvalid(false);
    } catch {
      setInvalid(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Group foot={t("update.proxyHint")}>
      <Row title={t("update.proxy")} desc={value || undefined}>
        <div className="segmented wrap" role="group" aria-label={t("update.proxy")}>
          {["", GH_PROXY].map((prefix) => (
            <button key={prefix} type="button" disabled={busy} className={value === prefix ? "active" : ""}
              aria-pressed={value === prefix} onClick={() => void save(prefix)}>
              {prefix ? "GH-Proxy" : t("update.direct")}
            </button>
          ))}
          <button type="button" disabled={busy} className={custom ? "active" : ""} aria-pressed={custom}
            aria-expanded={editing} aria-controls={editing ? `${id}-form` : undefined}
            onClick={() => { setEditing(!editing); setInvalid(false); }}>
            {t("update.custom")}
          </button>
        </div>
      </Row>
      {editing && (
        <form id={`${id}-form`} className="row stack" aria-label={t("update.proxy")} onSubmit={(e) => {
          e.preventDefault();
          if (!busy && input.current?.value.trim()) void save(input.current.value.trim());
        }}>
          <div className="field">
            <label className="field-label" htmlFor={id}>{t("update.prefix")}</label>
            <div id={`${id}-hint`} className="field-hint">{t("update.prefixHint")}</div>
            <input ref={input} id={id} name="updateProxy" type="url" required maxLength={512} autoFocus
              className={`text-input mono ${invalid ? "invalid" : ""}`} defaultValue={custom ? value : ""}
              placeholder="https://proxy.example.com/" autoComplete="off" autoCapitalize="off" spellCheck={false}
              disabled={busy} aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : `${id}-hint`}
              onChange={() => setInvalid(false)} />
            {invalid && <div id={`${id}-error`} role="alert" className="field-error">{t("update.invalidProxy")}</div>}
          </div>
          <div className="form-actions">
            <button type="button" className="ghost-btn" onClick={() => setEditing(false)}>{t("confirm.cancel")}</button>
            <button type="submit" className="primary-btn" disabled={busy}>{t("server.save")}</button>
          </div>
        </form>
      )}
    </Group>
  );
}

/**
 * 自动更新（桌面版，有更新源的构建才有）：现在怎么样、一个按钮（检查 / 更新 / 重试）、更新通道、自动检查。
 * 检查、下载、安装都在 Rust 里，这里只显示和转达
 */
function UpdatesPage({ u }: { u: UpdateStatus }) {
  const t = useT();
  const updates = api.updates!;
  const release = "release" in u ? u.release : null;
  const pct = u.state === "downloading" && u.total > 0 ? Math.min(100, Math.floor((u.received * 100) / u.total)) : 0;
  const showRestartHint = u.canInstall && (u.state === "available" || (u.state === "failed" && release));
  const installing = u.state === "downloading" || u.state === "installing";
  return (
    <>
      <h1 className="page-title">{t("settings.updates")}</h1>
      <Group>
        <div className="row stack">
          <div className="update-head">
            <div className="row-text">
              <div className={`update-state ${u.state}`} role={u.state === "failed" ? "alert" : undefined}>
                {updateStateText(u)}
                {release?.prerelease && <span className="badge warn">{t("update.prereleaseBadge")}</span>}
              </div>
              <div className="row-desc">{t("about.desktop", { version: u.current })}</div>
            </div>
            <UpdateButton u={u} />
          </div>
          {u.state === "downloading" && (
            <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${pct}%` }} />
            </div>
          )}
          {release && (
            <button className="text-btn left" onClick={() => void updates.openPage()}>
              {t("update.notes")}
            </button>
          )}
          {showRestartHint && <div className="row-desc">{t("update.restartHint")}</div>}
          {!u.canInstall && release && <div className="row-desc">{t("update.manualHint")}</div>}
        </div>
      </Group>
      <Group title={t("update.channel")} foot={t(`update.channelHint.${u.channel}` as const)}>
        <Row title={t("update.channel")}>
          <div className="segmented" role="group" aria-label={t("update.channel")}>
            {CHANNELS.map((c) => (
              <button
                key={c}
                className={u.channel === c ? "active" : ""}
                disabled={installing}
                aria-pressed={u.channel === c}
                onClick={() => void updates.setChannel(c)}
              >
                {t(`update.channel.${c}` as const)}
              </button>
            ))}
          </div>
        </Row>
        <ToggleRow
          title={t("update.auto")}
          desc={t("update.autoHint")}
          checked={u.autoCheck}
          onChange={(on) => void updates.setAutoCheck(on)}
        />
      </Group>
      {u.proxy != null && <UpdateProxy value={u.proxy} disabled={installing} />}
    </>
  );
}

/** 更新现在怎么样了 */
function updateStateText(u: UpdateStatus): string {
  switch (u.state) {
    case "idle":
      return t("update.idle");
    case "checking":
      return t("update.checking");
    case "upToDate":
      return t("update.upToDate");
    case "available":
      return t("update.available", { version: u.release.version });
    case "downloading": {
      const pct = u.total > 0 ? Math.min(100, Math.floor((u.received * 100) / u.total)) : 0;
      return t("update.downloading", { version: u.release.version, pct });
    }
    case "installing":
      return t("update.installing", { version: u.release.version });
    case "failed": {
      const reason = updateProblemText(u.problem);
      return u.release
        ? t("update.failedInstall", { version: u.release.version, reason })
        : t("update.failedCheck", { reason });
    }
  }
}

/** 找到了新版本是"更新"（不能自己装时是"去下载"），没能更新是"重试"，其它时候是"检查更新" */
function UpdateButton({ u }: { u: UpdateStatus }) {
  const t = useT();
  const updates = api.updates;
  if (!updates || u.state === "downloading" || u.state === "installing") return null;
  const release = "release" in u ? u.release : null;
  const manual = !u.canInstall || (u.state === "failed" && u.problem.kind === "noPermission");
  if (release) {
    const label = manual ? t("update.download") : t(u.state === "failed" ? "update.retry" : "update.install");
    return (
      <button className="primary-btn" onClick={() => void updates.install()}>
        <IconDownload size={15} />
        {label}
      </button>
    );
  }
  return (
    <button className="ghost-btn" disabled={u.state === "checking"} onClick={() => void updates.check()}>
      <IconRefresh size={14} className={u.state === "checking" ? "spin" : undefined} />
      <span>{t("update.check")}</span>
    </button>
  );
}

// ───────────────────────── 关于 ─────────────────────────

const PROJECT_URL = "https://github.com/sqlpxc/rete";

function AboutPage() {
  const t = useT();
  const lang = useLang();
  const app = useStore((s) => s.app);
  const host = useStore((s) => s.host);
  const web = api.kind === "web";
  const info = appInfoView(app);
  return (
    <>
      <h1 className="page-title">{t("settings.about")}</h1>
      <div className="about-head">
        <Logo size={52} />
        <div>
          <div className="about-name">{info.productName}</div>
          <div className="row-desc">{t("about.tagline")}</div>
          <div className="row-desc">{t(web ? "about.web" : "about.desktop", { version: app?.version ?? "—" })}</div>
        </div>
      </div>

      <Group title={moduleText("about.attribution", lang)}>
        <Row title={moduleText("about.manufacturer", lang)} desc={<span className="mono">{info.manufacturer}</span>} />
        <Row title={moduleText("about.mitCopyright", lang)} desc={<span className="mono">{info.mitCopyright}</span>} />
      </Group>

      <Group title={moduleText("about.license", lang)}>
        <div className="row stack">
          <div className="row-text">
            <div className="row-title">{moduleText("about.mitLicenseNotice", lang)}</div>
            <pre className="about-license">{info.mitLicenseNotice}</pre>
          </div>
        </div>
      </Group>

      {!web && (
        <Group>
          <div className="row stack">
            <OfflineNotices lang={lang} />
          </div>
        </Group>
      )}

      <Group title={moduleText("about.identifiers", lang)}>
        {info.brandId && (
          <Row title={moduleText("about.brandId", lang)} desc={<span className="mono">{info.brandId}</span>}>
            <CopyButton text={info.brandId} />
          </Row>
        )}
        {info.defaultServer && (
          <Row title={moduleText("about.defaultServer", lang)} desc={<span className="mono">{info.defaultServer}</span>}>
            <CopyButton text={info.defaultServer} />
          </Row>
        )}
        {info.identifiers.map((entry) => (
          <Row key={entry.id} title={moduleText(entry.labelKey, lang)} desc={<span className="mono">{entry.value}</span>}>
            {entry.value !== MISSING_ATTRIBUTION && <CopyButton text={entry.value} />}
          </Row>
        ))}
      </Group>

      <Group>
        <Row
          title="GitHub"
          desc={
            <a className="text-btn" href={PROJECT_URL} target="_blank" rel="noopener noreferrer">
              {PROJECT_URL}
            </a>
          }
        >
          <CopyButton text={PROJECT_URL} />
        </Row>
      </Group>

      {/* 设置、本机的控制码、我的设备都在这个文件里 */}
      {app?.configPath && (
        <Group title={t("menu.config")} foot={t("menu.configHint")}>
          <div className="row">
            <div className="row-text">
              <div className="path">{breakablePath(app.configPath)}</div>
            </div>
            <div className="row-control">
              <CopyButton text={app.configPath} />
            </div>
          </div>
        </Group>
      )}

      {/* 网页版：浏览器会拦下这些快捷键 */}
      {!web && (
        <Group title={t("menu.shortcuts")} foot={t("menu.shortcutsHint")}>
          <div className="row">
            <div className="keys-grid">
              <Keys keys={["Ctrl", "T"]}>{t("shortcut.newTab")}</Keys>
              <Keys keys={["Ctrl", "W"]}>{t("shortcut.closeTab")}</Keys>
              <Keys keys={["Ctrl", "Tab"]}>{t("shortcut.nextTab")}</Keys>
              <Keys keys={["Ctrl", "1~9"]}>{t("shortcut.nthTab")}</Keys>
              <Keys keys={["Ctrl", "Shift", "T"]}>{t("shortcut.reopen")}</Keys>
              <Keys keys={["Ctrl", ","]}>{t("shortcut.settings")}</Keys>
            </div>
          </div>
        </Group>
      )}

      {!web && api.host && (
        <Group>
          {host?.canUninstall && (
            <Row
              title={
                <span className="row-title-icon">
                  <IconTrash size={15} />
                  {t("about.uninstall")}
                </span>
              }
              desc={t("about.uninstallHint")}
            >
              <button className="ghost-btn small" onClick={() => hostAction({ cmd: "uninstall" })}>
                {t("about.uninstall")}
              </button>
            </Row>
          )}
          <Row
            title={
              <span className="row-title-icon">
                <IconLogOut size={15} />
                {t("about.quit")}
              </span>
            }
            desc={t("about.quitHint")}
          >
            <button className="danger-ghost small" onClick={() => store.setConfirm({ kind: "quit" })}>
              {t("about.quit")}
            </button>
          </Row>
        </Group>
      )}
    </>
  );
}

/** 长路径只在分隔符后面换行，不把文件名从中间断开 */
function breakablePath(path: string): ReactNode[] {
  return path.split(/(?<=[\\/])/).map((part, i) => (
    <span key={i}>
      {part}
      <wbr />
    </span>
  ));
}

function Keys({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <>
      <span className="keys">
        {keys.map((k) => (
          <kbd key={k}>{k}</kbd>
        ))}
      </span>
      <span>{children}</span>
    </>
  );
}
