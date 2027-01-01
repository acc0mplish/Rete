// 远程会话：输入采集 + 光标同步 + 自动重连；画面和声音在控制台的 Worker 里解码、绘制（见 console.ts）。
//
// 性能要点：
// * 画面是被控端打好的媒体包，经 WebSocket 原样进到 Worker（桌面版和网页版一样，零 JSON），
//   读一下头就把码流切片交给 VideoDecoder，画到 OffscreenCanvas 上：主线程忙的时候也不耽误；
// * 鼠标三种模式（自动 / 桌面 / 游戏，见 input.ts），按设备记住：自动模式在被控端隐藏光标时（游戏里转视角等）
//   改发相对移动并锁定本机指针；游戏模式一直这样，并让被控端把光标画进画面里（QualitySettings.drawCursor）；
// * 解码器 optimizeForLatency，帧解码后立即绘制到 desynchronized Canvas，不排队等 vsync；
// * 鼠标移动按 8ms 合并，按键/点击立即发送；
// * 切到其它标签时限帧、限码率；控制台隐藏且没有可见弹窗时暂停视频，旧被控端仍按后台画质发送；
// * 默认按窗口大小请求分辨率，尽量只缩放一次（见 fit.ts）；本地缩放时只按画质上限请求，再由控制端缩放；
// * 原始大小显示、画面比窗口大时，画面按滚屏方式跟着指针滚动（自动滚动 / 滚动条 / 边缘滚动，见 scroll-style.ts）；
// * 多屏（可选，默认只看一个显示器）：同时看对方的好几个显示器，每个显示器一路画面、一个 canvas，
//   按它们在对方桌面上的位置拼在一起（见 screens.ts），鼠标在哪一块上就操作哪个显示器；
// * 弹出窗口（可选）：多屏时可以把其中一个显示器放到单独的窗口里（本机也有好几个显示器时一个窗口放一个，各自全屏，
//   见 popout.ts）。那一路画面的 canvas 换到那个窗口里，还是同一个 Worker 画；主窗口里拼的是剩下的几路，至少留一路；
// * 本地缩小时在 Worker 里用显卡重采样；画面增强（可选）还会处理放大和锐化（见 enhance.ts）；
// * 只有当前正在查看的会话播放声音，其余会话通知被控端停止采集声音；
// * 本机麦克风（可选，默认关）：也只发给当前正在查看的会话，被控端放进它的虚拟麦克风（见 mic.ts）；
// * 本机的手柄（对方说了能接时，默认开）：只交给正在操作的会话，对方插成虚拟的 Xbox 360 手柄，游戏让它震动时这里跟着震（见 gamepad.ts）；
// * 防窥模式（Windows、macOS 被控端）：新建桌面时可按设备请求开启。实际状态由对方整台电脑共享，
//   断线重连时带上本次的开关，不用它覆盖设备偏好；
// * 音画同步（可选）：按采集时间把画面推迟到与声音对齐后再解码显示，见 avsync.ts（也在 Worker 里）。
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import {
  api,
  toProblem,
  type Codec,
  type Annotation,
  type AppWindow,
  type ApplicationState,
  type Command,
  type DisplayInfo,
  type InputEvent,
  type ModifierMode,
  type MouseMode,
  type Problem,
  type QualitySettings,
  type ResumeToken,
  type RouteStats,
  type SavedDevice,
  type SessionEvent,
  type SessionTarget,
  type MicState,
  type CameraState,
  type Platform,
  type PrivacyState,
  type ExtensionState,
  type ExtensionPosition,
  type VirtualDisplaySettings,
  type VirtualDisplayStatus,
  type VirtualLayoutStatus,
  type VirtualMonitor,
  type GamepadSupport,
  type StreamView,
  type SystemAction,
  type FileEntry,
  type FileError,
  type WatermarkReport,
  type HostPowerAccess,
  type HostPowerOperation,
  type HostPowerOutcome,
  type HostPowerPlatform,
  type HostPowerView,
  type HostPowerReadingView,
} from "./api";
import type { HostPowerReading } from "./session-power-policy";
import type { LiveSurfaceSnapshot } from "./live-surface";
import type { LocalFiles } from "./files";
import { loadModuleEntry, type AppRemoteEntry, type ClipboardFilesEntry, type MediaCameraEntry, type MediaMicEntry } from "../modules/runtime";
import * as media from "./media";
import { AudioOutput } from "./audio";
import type { MicCapture, MicError } from "./mic";
import type { CameraCapture, CameraError } from "./camera";
import { disconnectParked, type PendingOpen } from "./hidden-close";
import { ConnectionAttempt } from "./connection-attempt";
import { INPUT_PROTECTION_REQUIRED_DETAIL, reportsInputProtectionRequired } from "./input-protection";
import { extensionResolution, oriented, validVirtualLayout, type ExtensionChoice, type Orientation } from "./connection-form";
import { watchLocalScreen } from "./local-screen";
import { RemoteInput, type Locate } from "./input";
import {
  effectiveModifierSwap, isModifierHost, isModifierMode, modifierControllerPlatform, modifierModulesAvailable,
  MODIFIER_BUILD_ENABLED,
} from "./modifier-mode";
import { t } from "./i18n";
import type { Cursor, CursorShape } from "./cursor";
import type { ShortcutMode } from "./keyboard-lock";
import { gamepads, MAX_PADS, type GamepadTarget } from "./gamepad";
import type { AvSyncStats } from "./avsync";
import { FrameRateBoundary } from "./frame-rate-boundary";
import { bestCodec, codecUsable } from "./codec";
import { rivVideoMask } from "./riv";
import type { MediaView, NativeVideoStatus, VideoRect } from "./console";
import { RECOVERS, type SessionNotice } from "./messages";
import { CODEC_LABEL } from "./presets";
import { store } from "./store";
import { fitSize } from "./fit";
import { renderPlan, type Area } from "./enhance";
import { hitTest, layoutTiles, placeDisplays, type Rect } from "./screens";
import { Popout } from "./popout";
import {
  applyWindowPlacement, captureWindowPlacement, monitorLayoutKey, readMonitorLayout, resolveMonitorLayout, resolveMonitorSelection,
  type MonitorLayout, type WindowPlacement,
} from "./monitor-layout";
import type { ApplicationWindow } from "./application-window";
import { ViewScroll } from "./scroll-style";
import { toolbarModuleEnabled } from "../components/toolbarModules";
import { ViewerFitSession, captureMonitorWindows, displaySnapshot, measureViewer, sameDisplaySettings, sameLayoutSettings, updateScaleView, wantedDisplays, wantedStreamView } from "./viewer-fit-session";
import type { ViewerFitContext, ViewerFitPlan, ViewerFitState } from "./viewer-fit";
import { textSendBuildAllowed, textSendConnection, validTypedText } from "./text-send";
import { LIVE_CHAT_BUILD_ENABLED, LiveChatState } from "./live-chat-state";

declare const __RETE_APP_LOCK_MS__: number | null | undefined;
declare const __RETE_MANAGED_QUALITY__: unknown;
declare const __RETE_BRANDING__: unknown;
declare const __RETE_OTP_POLICY__: unknown;

/** waiting = 对方掉线了，等它重新上线（服务器会通知，见 hostOnline） */
export type SessionState = "connecting" | "live" | "reconnecting" | "waiting" | "closed";
export type DesktopMode = "desktop" | "viewOnly" | "application" | "extension";
/** Host-reported file-transfer approval for the current connection; missing event denies both. */
export type FileTransferState = Readonly<{ filesManager: boolean; clipboardFiles: boolean }>;
/** Host-issued capture approval bound to the surface epoch it was received on. */
export type HostCaptureApproval = Readonly<{
  display: number;
  surface: number;
  grant: number;
  surfaceEpoch: object;
}>;

/** Real host-issued peripheral module (mic, camera, gamepad) identifiers. */
export type PeripheralModule = "media.mic" | "media.camera" | "input.gamepad";
export type PeripheralApproval = "none" | "pending" | "approved" | "denied" | "expired" | "revoked";
export type PeripheralOccupancy = "free" | "self" | "other";
/** Real host-issued approximation of peripheral approval and occupancy for one module. */
export type PeripheralState = Readonly<{
  module: PeripheralModule;
  approval: PeripheralApproval;
  occupancy: PeripheralOccupancy;
  revoked: boolean;
}>;
export type PeripheralStateMap = Readonly<Partial<Record<PeripheralModule, PeripheralState>>>;

/** Host-reported remote power state bound to the current live desktop connection. */
export type RemoteHostPowerState = Readonly<{
  access: HostPowerAccess;
  hostPlatform: HostPowerPlatform;
  negotiatedSleepHold: boolean;
  hostPower?: HostPowerReading;
}>;

type HostPowerPending = {
  operation: HostPowerOperation;
  succeed: (leaseId: string | null) => void;
  fail: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

const HOST_POWER_TIMEOUT_MS = 10_000;
const HOST_POWER_MAX_TTL_MS = 60_000;
const HOST_POWER_ACCESS = new Set<HostPowerAccess>(["allowed", "excluded", "denied", "unsupported", "revoked"]);
const HOST_POWER_PLATFORMS = new Set<HostPowerPlatform>(["Macos", "Windows", "Linux"]);
const HOST_POWER_BATTERY_STATES = new Set<HostPowerReadingView["state"]>(["battery", "charging", "pluggedIn"]);
const HOST_POWER_OUTCOMES = new Set<HostPowerOutcome>(["ok", "denied", "unavailable", "unsupported", "stale", "failed"]);

function validHostPowerView(raw: unknown): HostPowerView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const access = value.access;
  const hostPlatform = value.hostPlatform;
  const negotiatedSleepHold = value.negotiatedSleepHold;
  const powerRaw = value.power;
  if (typeof access !== "string" || !HOST_POWER_ACCESS.has(access as HostPowerAccess)) return null;
  if (typeof hostPlatform !== "string" || !HOST_POWER_PLATFORMS.has(hostPlatform as HostPowerPlatform)) return null;
  if (typeof negotiatedSleepHold !== "boolean") return null;
  let power: HostPowerReadingView | null = null;
  if (powerRaw !== null) {
    if (typeof powerRaw !== "object") return null;
    const reading = powerRaw as Record<string, unknown>;
    const percent = reading.percent;
    const state = reading.state;
    const ttlMs = reading.ttlMs;
    if (typeof percent !== "number" || !Number.isSafeInteger(percent) || percent < 0 || percent > 100) return null;
    if (typeof state !== "string" || !HOST_POWER_BATTERY_STATES.has(state as HostPowerReadingView["state"])) return null;
    if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > HOST_POWER_MAX_TTL_MS) {
      return null;
    }
    power = { percent, state: state as HostPowerReadingView["state"], ttlMs };
  }
  return {
    access: access as HostPowerAccess,
    hostPlatform: hostPlatform as HostPowerPlatform,
    negotiatedSleepHold,
    power,
  };
}

function validHostPowerLease(
  operation: HostPowerOperation,
  outcome: HostPowerOutcome,
  raw: unknown,
): string | null | undefined {
  const absent = raw === null || raw === undefined;
  if (operation === "acquire" && outcome === "ok") {
    if (typeof raw !== "string" || raw.trim() === "" || raw.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
    return raw;
  }
  return absent ? null : undefined;
}

function hostPowerLeaseArgument(value: unknown): string | null {
  const raw = typeof value === "string"
    ? value
    : value !== null && typeof value === "object" && "leaseId" in value
      ? (value as { leaseId?: unknown }).leaseId
      : undefined;
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

function peripheralEventState(ev: SessionEvent): PeripheralState | undefined {
  if (ev.type !== "peripheral") return undefined;
  const { module, approval, occupancy, revoked } = ev;
  if (module !== "media.mic" && module !== "media.camera" && module !== "input.gamepad") return undefined;
  if (approval !== "none" && approval !== "pending" && approval !== "approved" &&
      approval !== "denied" && approval !== "expired" && approval !== "revoked") return undefined;
  if (occupancy !== "free" && occupancy !== "self" && occupancy !== "other") return undefined;
  if (typeof revoked !== "boolean") return undefined;
  return Object.freeze({ module, approval, occupancy, revoked });
}

/** True when every gamepad event only releases held input (or reports rest). */
function gamepadReleaseEvents(events: readonly InputEvent[]): boolean {
  return events.length > 0 && events.every((event) => {
    if (event.type === "releaseAll" || event.type === "gamepadRemoved") return true;
    if (event.type !== "gamepad") return false;
    return !event.buttons && !event.leftTrigger && !event.rightTrigger &&
      !event.leftX && !event.leftY && !event.rightX && !event.rightY;
  });
}
type VideoMode = "active" | "background" | "paused";

type QualityReports = {
  selectedCodec?: Codec;
  requestedCodec: Codec | null;
  requestedFps: number | null;
  receivedFps: number | null;
  presentedFps: number | null;
  encoderCodec: Codec | null;
  hostCodecs: Codec[] | undefined;
};
/** fit 和 localFit 都把画面放进窗口，只有 fit 按窗口限制串流分辨率；native 按固定倍率显示。 */
export const SCALE_MODES = ["fit", "localFit", "native"] as const;
export type ScaleMode = (typeof SCALE_MODES)[number];
/** 固定倍率（1:1 单独列为“原始大小”） */
export const ZOOM_LEVELS = [0.5, 0.75, 1.5, 2, 2.5, 3, 3.5, 4] as const;
const MIN_ZOOM = ZOOM_LEVELS[0];
const MAX_ZOOM = ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
// 短时 GPU/解码器故障先回到可用的 Canvas。持续失败时停止重试，不能因刚出首帧就重置预算。
const NATIVE_RETRY_MS = [500, 2000, 5000];
const NATIVE_STABLE_MS = 30_000;

export interface Stats {
  fps: number;
  fpsSequence?: number;
  fpsIntervalMs?: number | null;
  fpsIntervalStartUs?: number | null;
  rttSequence?: number;
  kbps: number;
  rttMs: number | null;
  width: number;
  height: number;
  decodeMs: number;
  /** 当前媒体选路；本次连接还没收到统计时不显示 */
  direct: boolean | null;
  route?: RouteStats;
}

function initialStats(): Stats {
  return { fps: 0, kbps: 0, rttMs: null, width: 0, height: 0, decodeMs: 0, direct: null };
}

export interface EncoderState {
  codec: Codec;
  name: string;
  hardware: boolean;
  width: number;
  height: number;
}

const BACKGROUND_FPS = 5;
/** 被控端 QualitySettings::sanitized 接受的最低码率 */
const MIN_BITRATE_KBPS = 100;
/** 一个会话最多同时看几个显示器（rete_proto::MAX_STREAMS） */
const MAX_STREAMS = 4;
/** 一个光标形状按几种比例生成的图片留着（主窗口和弹出窗口里的比例可能不一样） */
const MADE_CURSORS = 4;
/** 显示区域的大小停下来这么久才按新大小请求分辨率（拖动窗口边框时不要每一下都让对方重建编码器） */
const VIEW_LIMIT_DELAY_MS = 400;
const MAX_RETRIES = 30;
/** 等对方上线时，保险起见每隔这么久也试一次（正常情况下服务器会在对方上线时马上通知） */
const WAIT_CHECK_MS = 60_000;
/** 没连上服务器（网页版还有控制端服务）时多久试一次；连上时马上会试（serverConnected） */
const NO_SERVER_RETRY_MS = 5_000;
/**
 * 服务器的明确回答：自动重试只会被当成在猜控制码。
 * kicked：重连凭证作废了（对方断开过所有控制端，或者换了控制码），连上过的会话不再自动重连（见 connect）。
 * 端到端握手的问题要用户决定：对方的身份变了（信任新的身份？）、要配对码、版本不兼容
 */
const GIVE_UP = new Set<Problem["kind"]>([
  "codeNotFound", "rateLimited", "invalidCode", "kicked",
  "hostKeyChanged", "pairingRequired", "pairingFailed", "pairingUnavailable", "peerIncompatible",
  "applicationUnavailable", "extensionUnavailable",
]);
/** 与服务器（网页版还有控制端服务）的连接断了：等重新连上再试，不计入重试次数 */
const NO_SERVER = new Set<Problem["kind"]>(["notConnected", "serverLost", "serverUnreachable", "consoleLost"]);
/** 不盖住其他提示，手动关闭后在这个标签里不再弹出。 */
type TipKind = "awdl" | "windowsToGo" | "audioFailed";

// The source-only session fixtures omit browser imports.
const modifierEnabled = typeof MODIFIER_BUILD_ENABLED !== "undefined" && MODIFIER_BUILD_ENABLED;
const sessionChatBuildEnabled = () => typeof LIVE_CHAT_BUILD_ENABLED !== "undefined" && LIVE_CHAT_BUILD_ENABLED;
const modifierController = modifierEnabled
  && modifierModulesAvailable(BUILD_PROFILE, api.kind, EXCLUDED_MODULE_IDS)
  ? modifierControllerPlatform(globalThis.navigator)
  : null;

let nextId = 1;
let nextQualityConnection = 1;

const WATERMARK_REPORT_MAX_WINDOW_MS = 15_000;
function validWatermarkReport(raw: unknown): WatermarkReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const {
    organization, sessionReference, display, generation, frame, trace,
    applied, observedAt, ttlMs, proof,
  } = raw as Record<string, unknown>;
  const index = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const positive = (value: unknown): value is number => index(value) && value >= 1;
  if (proof !== "encoderAccepted" || typeof applied !== "boolean") return null;
  if (!index(organization) || !positive(sessionReference) || !index(display) ||
      !positive(generation) || !positive(frame) || !index(trace) ||
      !index(observedAt) || !positive(ttlMs)) return null;
  if (ttlMs > WATERMARK_REPORT_MAX_WINDOW_MS) return null;
  if (applied && (organization === 0 || trace === 0)) return null;
  return {
    organization, sessionReference, display, generation, frame, trace,
    applied, observedAt, ttlMs, proof: "encoderAccepted",
  };
}

export class RemoteSession implements GamepadTarget {
  /** 桌面会话（和终端会话一起放在标签里，见 store.ts 的 Session） */
  readonly kind = "desktop" as const;
  /** Desktop credential-vault first pairing: no retry, reconnect, pin or resume persistence. */
  readonly vault: boolean;
  /** 当前生效的模式。重连沿用它；应用和扩展屏不参与切换。 */
  mode: DesktopMode;
  readonly initialMode: DesktopMode;
  /** null：尚未收到权限或对方是旧版本。 */
  viewOnlyLocked: boolean | null = null;
  viewOnlyPending = false;
  /** 由被控端确认的本次桌面布局。换屏、失去控制权、重连后旧笔画作废。 */
  annotationGeneration = 0;
  /** Selection token for display: replace with a new object on reconnect, display selection change, or entering view-only mode, invalidating old OCR and thumbnail approvals. */
  private surfaceEpochValue: object = {};
  get surfaceEpoch(): object { return this.surfaceEpochValue; }
  annotating = false;
  private resumeClipboard = false;
  get application() { return this.mode === "application"; }
  get viewOnly() { return this.mode === "viewOnly"; }
  appState: ApplicationState | null = null;
  appWindows: AppWindow[] = [];
  appWindow: AppWindow | null = null;
  appReady = false;
  appPopupBlocked = false;
  appSeparate = true;
  private appFirstSeq?: number;
  private appSelection?: symbol;
  private renewAppInput?: () => void;
  readonly id = `s${nextId++}`;
  readonly code: string;
  readonly server: string;
  private readonly link: SessionTarget["link"];
  /** 画面：包着每一路画面的 canvas（只看一个显示器时只有一个）。键盘焦点、鼠标事件、锁定指针都在它上面 */
  readonly screen: HTMLDivElement;

  state: SessionState = "connecting";
  /** 上次断开的原因（显示时才变成文字，见 messages.ts） */
  closedReason: Problem | null = null;
  sid: number | null = null;
  hostName = "";
  hostOs = "";
  hostVersion = "";
  displays: DisplayInfo[] = [];
  /** 第 0 路画面是哪个显示器 */
  currentDisplay = 0;
  /** 对方现在每一路画面是哪个显示器（第 i 项是第 i 路） */
  shown: number[] = [0];
  /** 对方最多能同时发几路画面（hello 之前不知道，当作 1） */
  maxStreams = 1;
  /** 同时看对方所有的显示器（用户开关，默认只看一个） */
  allDisplays = false;
  private monitorLayout: MonitorLayout | null = null;
  private layoutRestorePending = false;
  private initialWebLayoutPending = false;
  private layoutRevision = 0;
  private monitorConnection = 0;
  private displayConnection = 0;
  private readonly automaticOpenings = new WeakSet<Popout>();
  private readonly restoreOpenings = new WeakSet<Popout>();
  private readonly interruptedOpenings = new Set<string>();
  monitorLayoutWarning = false;
  hostCodecs?: Codec[];
  /** 对方报告的平台（hello 之前为 null，这时按 hostOs 猜） */
  hostPlatform: Platform | null = null;
  /** 对方支持的系统操作（手机的返回、主页……）；电脑为空 */
  hostActions: SystemAction[] = [];
  encoder: EncoderState | null = null;
  stats = initialStats();
  private lastFpsSequence = 0;
  // Undefined preserves startup metrics. Null means the link has no clock.
  private rateBoundary?: FrameRateBoundary | null;

  private invalidateFrameRates(changed = true) {
    if (this.qualityReports) {
      if (changed && this.qualityConnection != null) {
        const request = this.link?.measurementFence;
        if (request) {
          const boundary = this.rateBoundary ??= new FrameRateBoundary();
          void boundary.change(() => this.rateBoundary === boundary ? request.call(this.link) : undefined);
        } else {
          this.rateBoundary = null;
        }
      }
      this.qualityReports.receivedFps = null;
      this.qualityReports.presentedFps = null;
    }
    if (this.stats?.fpsIntervalMs != null) this.stats = { ...this.stats, fpsIntervalMs: null };
  }

  private receiveFrameRate(ev: Extract<SessionEvent, { type: "stats" }>) {
    const sequence = ev.fpsSequence;
    const legacy = sequence === undefined && ev.fpsIntervalMs == null;
    // Consume even paused or incomplete intervals. Route updates can repeat them later.
    const fresh = sequence !== undefined && Number.isSafeInteger(sequence) && sequence > this.lastFpsSequence;
    if (fresh) this.lastFpsSequence = sequence;
    const active = this.videoMode !== "paused" && (!this.application ||
      (this.appFirstSeq !== undefined && this.appState !== "minimized"));
    const duration = ev.fpsIntervalMs;
    const eligible = this.rateBoundary === undefined || this.rateBoundary?.accepts(ev.fpsIntervalStartUs);
    const measured = active && this.qualityConnection !== null && fresh && eligible &&
      duration != null && Number.isFinite(duration) && duration >= 1;
    if (this.qualityReports) {
      this.qualityReports.receivedFps = measured || (active && legacy && this.rateBoundary === undefined) ? ev.fps : null;
    }
    return legacy ? undefined : measured ? duration : null;
  }

  private qualityReports: QualityReports | null = null;
  private nativeQualityReports: QualityReports | null = null;
  /** Host file-transfer approval; cleared whenever the connection identity resets. */
  private fileTransferState: FileTransferState | null = null;
  /** Host capture approval for the current connection/surface; cleared on reset, display change, mode change, or revocation. */
  private captureApprovalState: HostCaptureApproval | null = null;
  /** Real host-issued peripheral approval/occupancy state; cleared on reset, disconnect, or malformed events. */
  private peripheralStates: Partial<Record<PeripheralModule, PeripheralState>> = {};
  private peripheralSnapshotValue: PeripheralStateMap | null = null;
  /** Real host watermark report bound to this connection and shown display. */
  private watermarkBinding: {
    report: WatermarkReport;
    evidence: NonNullable<LiveSurfaceSnapshot["watermark"]>;
    sid: number;
    transportEpoch: number | undefined;
    qualityConnection: number;
    surfaceEpoch: object;
  } | null = null;
  /** Host-reported power state bound to the current live desktop connection. */
  private hostPowerBinding: {
    state: RemoteHostPowerState;
    sid: number | null;
    transportEpoch: number | undefined;
    qualityConnection: number | null;
  } | null = null;
  private hostPowerPending = new Map<number, HostPowerPending>();
  private nextHostPowerRequestId = 1;

  /** Latest host file-transfer approval snapshot, or null when none was reported for this connection. */
  get fileTransfer(): FileTransferState | null {
    const state = this.fileTransferState;
    return state ? { filesManager: state.filesManager, clipboardFiles: state.clipboardFiles } : null;
  }

  /** Latest host-issued capture approval, or null before approval or after revocation. */
  get captureApproval(): HostCaptureApproval | null {
    const state = this.captureApprovalState;
    if (!state || !this.captureApprovalAllowed()) return null;
    if (state.surfaceEpoch !== this.surfaceEpochValue) return null;
    return state;
  }

  /** Capture approval only applies to a live, disposed-safe, writable desktop surface. */
  private captureApprovalAllowed(): boolean {
    return !this.disposed && this.kind === "desktop" && this.state === "live" &&
      this.mode === "desktop" && !this.viewOnly && !this.viewOnlyPending &&
      this.viewOnlyLocked !== true && this.privacyWanted !== true && this.closedReason == null;
  }

  /** Rotate the surface token and drop approvals and watermark evidence bound to the old surface. */
  private rotateSurfaceEpoch() {
    this.surfaceEpochValue = {};
    this.captureApprovalState = null;
    this.watermarkBinding = null;
  }

  /** Latest real host-issued peripheral state for this connection, or null when none was reported. */
  get peripheral(): PeripheralStateMap | null {
    return this.peripheralSnapshotValue ?? null;
  }

  /** Latest host-reported power state for the current live desktop connection, or null. */
  get hostPower(): RemoteHostPowerState | null {
    const binding = this.hostPowerBinding;
    if (!binding || !this.hostPowerLive()) return null;
    // An initial host status can arrive before connect() assigns sid/hello.
    // Adopt the live identity once it becomes known, then pin it.
    if (binding.sid === null && typeof this.sid === "number") binding.sid = this.sid;
    if (binding.transportEpoch === undefined && typeof this.transportEpoch === "number") {
      binding.transportEpoch = this.transportEpoch;
    }
    if (binding.qualityConnection === null && this.qualityConnection !== null) {
      binding.qualityConnection = this.qualityConnection;
    }
    if (binding.sid !== this.sid || binding.transportEpoch !== this.transportEpoch ||
        binding.qualityConnection !== this.qualityConnection) return null;
    const scope = this.hostPowerScope();
    const existing = (binding.state as { scope?: unknown }).scope;
    if (!existing || typeof existing !== "object" ||
        (existing as Record<string, unknown>).ownerId !== scope.ownerId ||
        (existing as Record<string, unknown>).sessionId !== scope.sessionId ||
        (existing as Record<string, unknown>).deviceId !== scope.deviceId ||
        (existing as Record<string, unknown>).connectionEpoch !== scope.connectionEpoch) {
      const next = {
        access: binding.state.access,
        hostPlatform: binding.state.hostPlatform,
        negotiatedSleepHold: binding.state.negotiatedSleepHold,
        ...(binding.state.hostPower ? { hostPower: binding.state.hostPower } : {}),
      } as RemoteHostPowerState;
      Object.defineProperty(next, "scope", { value: scope, enumerable: false });
      Object.freeze(next);
      binding.state = next;
    }
    return binding.state;
  }

  private hostPowerScope(): Readonly<{
    ownerId: string; sessionId: string; deviceId: string; connectionEpoch: number;
  }> {
    const sid = typeof this.sid === "number" ? this.sid : 0;
    const epoch = typeof this.transportEpoch === "number" ? this.transportEpoch : 0;
    const key = typeof this.hostKey === "string" && this.hostKey.length > 0 ? this.hostKey : null;
    return Object.freeze({
      ownerId: key ?? `sid:${sid}`,
      sessionId: this.id,
      deviceId: key ?? "host",
      connectionEpoch: epoch,
    });
  }

  /** Host power evidence applies only to a live, undisposed desktop connection. */
  private hostPowerLive(): boolean {
    const sid = this.sid;
    const epoch = this.transportEpoch;
    const quality = this.qualityConnection;
    return !this.disposed && this.kind === "desktop" && this.mode === "desktop" &&
      this.state === "live" && typeof sid === "number" && Number.isSafeInteger(sid) && sid >= 0 &&
      typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 &&
      typeof quality === "number" && Number.isSafeInteger(quality) && quality >= 0;
  }

  private hostPowerReceiptWallNow(): number {
    return Date.now();
  }

  /** Ask the host for a session sleep hold; the result carries the host-issued lease. */
  acquireHostPower(): Promise<{ leaseId: string }> {
    return new Promise<{ leaseId: string }>((resolve, reject) => {
      const request = this.enqueueHostPowerRequest("acquire", (leaseId) => {
        if (leaseId === null) reject(new Error("host power acquire returned no lease"));
        else resolve({ leaseId });
      }, reject);
      if (!request) return;
      this.dispatchHostPowerRequest(request.requestId, {
        cmd: "hostPower",
        sid: request.sid,
        requestId: request.requestId,
        operation: "acquire",
      });
    });
  }

  /** Release one host-issued lease; safe to retry with the same lease id. */
  releaseHostPower(leaseId: string): Promise<void> {
    const normalized = hostPowerLeaseArgument(leaseId);
    if (normalized === null) return Promise.reject(new Error("invalid host power lease"));
    // The host releases its hold when the session ends, so a late release
    // retry after teardown is already satisfied.
    if (this.disposed || this.state === "closed") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const request = this.enqueueHostPowerRequest("release", (returned) => {
        if (returned !== null) reject(new Error("host power release returned a lease"));
        else resolve();
      }, reject);
      if (!request) return;
      this.dispatchHostPowerRequest(request.requestId, {
        cmd: "hostPower",
        sid: request.sid,
        requestId: request.requestId,
        operation: "release",
        leaseId: normalized,
      });
    });
  }

  private hostPowerCommandSid(): number | null {
    if (this.disposed || this.state !== "live") return null;
    const sid = this.sid;
    if (typeof sid !== "number" || !Number.isSafeInteger(sid) || sid < 0) return null;
    return sid;
  }

  private allocateHostPowerRequestId(): number {
    let id = this.nextHostPowerRequestId;
    if (!Number.isSafeInteger(id) || id <= 0) id = 1;
    this.nextHostPowerRequestId = id >= Number.MAX_SAFE_INTEGER ? 2 : id + 1;
    return id;
  }

  private hostPowerPendingMap(): Map<number, HostPowerPending> {
    return (this.hostPowerPending ??= new Map());
  }

  private enqueueHostPowerRequest(
    operation: HostPowerOperation,
    succeed: (leaseId: string | null) => void,
    fail: (reason: unknown) => void,
  ): { sid: number; requestId: number } | null {
    const sid = this.hostPowerCommandSid();
    if (sid === null) {
      fail(new Error("host power session is not live"));
      return null;
    }
    const requestId = this.allocateHostPowerRequestId();
    const timer = setTimeout(() => {
      const current = this.hostPowerPendingMap().get(requestId);
      if (!current || current.timer !== timer) return;
      this.hostPowerPendingMap().delete(requestId);
      current.fail(new Error("host power request timed out"));
    }, HOST_POWER_TIMEOUT_MS);
    this.hostPowerPendingMap().set(requestId, { operation, succeed, fail, timer });
    return { sid, requestId };
  }

  private dispatchHostPowerRequest(requestId: number, command: Command): void {
    try {
      void Promise.resolve(this.link.command(command)).catch((error) => {
        this.failHostPowerRequest(requestId, error);
      });
    } catch (error) {
      this.failHostPowerRequest(requestId, error);
    }
  }

  private succeedHostPowerRequest(requestId: number, leaseId: string | null): void {
    const pending = this.hostPowerPendingMap().get(requestId);
    if (!pending) return;
    this.hostPowerPendingMap().delete(requestId);
    clearTimeout(pending.timer);
    pending.succeed(leaseId);
  }

  private failHostPowerRequest(requestId: number, reason: unknown): void {
    const pending = this.hostPowerPendingMap().get(requestId);
    if (!pending) return;
    this.hostPowerPendingMap().delete(requestId);
    clearTimeout(pending.timer);
    pending.fail(reason);
  }

  private cancelHostPowerRequests(reason: Error): void {
    const pending = this.hostPowerPending;
    if (!pending || pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.fail(reason);
    }
  }

  private applyHostPowerEvent(ev: Extract<SessionEvent, { type: "hostPower" }>): void {
    const raw = (ev as { state?: unknown }).state;
    if (raw === null) {
      this.hostPowerBinding = null;
      return;
    }
    const view = validHostPowerView(raw);
    if (!view) {
      this.hostPowerBinding = null;
      return;
    }
    let reading: HostPowerReading | undefined;
    if (view.power) {
      const receivedAt = this.hostPowerReceiptWallNow();
      const expiresAt = receivedAt + view.power.ttlMs;
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || !Number.isSafeInteger(expiresAt)) {
        this.hostPowerBinding = null;
        return;
      }
      reading = Object.freeze({
        percent: view.power.percent,
        state: view.power.state,
        observedAt: receivedAt,
        expiresAt,
      });
    }
    const state: RemoteHostPowerState = {
      access: view.access,
      hostPlatform: view.hostPlatform,
      negotiatedSleepHold: view.negotiatedSleepHold,
      ...(reading ? { hostPower: reading } : {}),
    };
    Object.freeze(state);
    this.hostPowerBinding = {
      state,
      sid: typeof this.sid === "number" && Number.isSafeInteger(this.sid) ? this.sid : null,
      transportEpoch: typeof this.transportEpoch === "number" ? this.transportEpoch : undefined,
      qualityConnection: this.qualityConnection,
    };
  }

  private applyHostPowerResult(ev: Extract<SessionEvent, { type: "hostPowerResult" }>): void {
    const requestId = (ev as { requestId?: unknown }).requestId;
    if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId <= 0) return;
    const pending = this.hostPowerPendingMap().get(requestId);
    if (!pending) return;
    const operationRaw = (ev as { operation?: unknown }).operation;
    const outcomeRaw = (ev as { outcome?: unknown }).outcome;
    if ((operationRaw !== "acquire" && operationRaw !== "release") ||
        typeof outcomeRaw !== "string" || !HOST_POWER_OUTCOMES.has(outcomeRaw as HostPowerOutcome)) {
      this.failHostPowerRequest(requestId, new Error("invalid host power result"));
      return;
    }
    const operation = operationRaw as HostPowerOperation;
    const outcome = outcomeRaw as HostPowerOutcome;
    const leaseId = validHostPowerLease(operation, outcome, (ev as { leaseId?: unknown }).leaseId);
    if (leaseId === undefined) {
      this.failHostPowerRequest(requestId, new Error("invalid host power result"));
      return;
    }
    if (operation !== pending.operation) {
      this.failHostPowerRequest(requestId, new Error("host power result operation mismatch"));
      return;
    }
    if (outcome !== "ok") {
      this.failHostPowerRequest(requestId, new Error(`host power ${operation} failed: ${outcome}`));
      return;
    }
    this.succeedHostPowerRequest(requestId, leaseId);
  }

  private peripheralApproved(module: PeripheralModule): boolean {
    const state = this.peripheralStates?.[module];
    return state?.approval === "approved" && !state.revoked && state.occupancy !== "other";
  }

  private resetPeripheralStates() {
    const current = this.peripheralStates;
    if ((this.peripheralSnapshotValue ?? null) === null && (!current || Object.keys(current).length === 0)) return;
    this.peripheralStates = {};
    this.peripheralSnapshotValue = null;
  }

  private setPeripheralStates(next: Partial<Record<PeripheralModule, PeripheralState>>) {
    const previous = this.peripheralStates ?? {};
    this.peripheralStates = next;
    this.peripheralSnapshotValue = Object.keys(next).length ? Object.freeze({ ...next }) : null;
    for (const module of ["media.mic", "media.camera", "input.gamepad"] as const) {
      if (previous[module] !== next[module]) {
        this.reconcilePeripheralDevice(module, previous[module], next[module]);
      }
    }
  }

  private reconcilePeripheralDevice(
    module: PeripheralModule,
    before: PeripheralState | undefined,
    after: PeripheralState | undefined,
  ) {
    const approved = (state: PeripheralState | undefined) =>
      !!state && state.approval === "approved" && !state.revoked && state.occupancy !== "other";
    const wasApproved = approved(before);
    const nowApproved = approved(after);
    // Pending keeps the user's request alive (mic/camera command stays enabled)
    // while local capture/send waits for approval. Denial, expiry, revocation,
    // busy ownership, a returned device, or a cleared state releases it.
    const released = !after || after.revoked ||
      after.approval === "denied" || after.approval === "expired" || after.approval === "revoked" ||
      after.occupancy === "other" ||
      (before?.occupancy === "self" && after.occupancy !== "self");
    if (module === "media.mic") {
      if (released) {
        const active = this.micEnabled || this.micCapturing || this.micOn;
        this.micEnabled = false;
        this.micDevice = null;
        if (this.micCapturing) {
          this.micCapturing = false;
          this.micCaptureAttempt = undefined;
          this.mic?.stop();
        }
        if (active || this.micOn) this.syncMic();
      } else {
        // Start capture on approval, and stop it if capture was active when a
        // new pending request replaced the previous approval.
        this.syncMic();
      }
      return;
    }
    if (module === "media.camera") {
      if (released) {
        if (this.cameraEnabled) this.setCameraEnabled(false);
        else if (this.cameraActive) {
          this.cameraActive = false;
          this.camera?.stop();
        }
      } else if (nowApproved) {
        if (this.cameraEnabled && this.cameraState === "streaming" && !this.cameraActive) {
          this.startCamera(this.cameraGeneration);
        }
      } else if (this.cameraActive) {
        this.cameraActive = false;
        this.camera?.stop();
      }
      return;
    }
    if (wasApproved !== nowApproved || !nowApproved) {
      this.syncGamepads();
      if (nowApproved && this.gamepadClaimed) gamepads.resync(this);
    }
  }

  /** Received canvas for the primary stream; the host capture approval is bound to this exact element. */
  get captureCanvas(): HTMLCanvasElement | null {
    return this.canvases[0] ?? null;
  }

  /** Latest host watermark evidence for the current connection and display, or null when unknown. */
  get hostWatermark(): NonNullable<LiveSurfaceSnapshot["watermark"]> | null {
    const bound = this.watermarkBinding;
    if (!bound || !this.watermarkLive() || this.sid === null || this.qualityConnection === null) return null;
    if (bound.sid !== this.sid || bound.transportEpoch !== this.transportEpoch ||
        bound.qualityConnection !== this.qualityConnection || bound.surfaceEpoch !== this.surfaceEpoch) return null;
    const report = bound.report;
    if (report.display !== this.currentDisplay || this.shown.length !== 1 ||
        this.shown[0] !== this.currentDisplay) return null;
    return bound.evidence;
  }

  private watermarkLive(): boolean {
    return !this.disposed && this.kind === "desktop" && this.mode === "desktop" &&
      this.state === "live" && this.sid !== null && this.qualityConnection !== null &&
      !this.viewOnly && !this.viewOnlyPending && !this.viewOnlyLocked;
  }

  /**
   * Local wall-clock receipt time used to bind a host-relative watermark TTL.
   * Host timestamps may be skewed and are never compared to this clock.
   */
  private watermarkReceiptWallNow(): number {
    return Date.now();
  }

  get qualityEvidence(): QualityReports & { videoMode: VideoMode } {
    const reports = this.qualityReports;
    return {
      selectedCodec: reports?.selectedCodec ?? this.settings.codec,
      requestedCodec: reports?.requestedCodec ?? null,
      requestedFps: reports?.requestedFps ?? null,
      receivedFps: reports?.receivedFps ?? null,
      presentedFps: this.videoMode === "active" ? reports?.presentedFps ?? null : null,
      videoMode: this.videoMode,
      encoderCodec: reports?.encoderCodec ?? null,
      hostCodecs: reports?.hostCodecs?.slice(),
    };
  }
  /** 画面上方的提示（显示时才变成文字，见 messages.ts） */
  notice: SessionNotice | null = null;
  /** 切换前后台或重连时，对方可能会再次上报同一问题。 */
  private readonly dismissedTips = new Set<TipKind>();
  /** 被控端为什么采集不到声音（英文技术信息）；正常、或者没开声音时为 null */
  audioError: string | null = null;
  settings: QualitySettings;
  scaleMode: ScaleMode = "fit";
  /** 本地缩放收到的画面；不改变画质设置 */
  zoom = 1;
  /** 双向同步剪贴板文本 */
  clipboardSync = true;
  /** 播放远程声音（用户开关；实际只在当前查看的会话上播放） */
  audioEnabled: boolean;
  /** 对方报告本会话的静音请求，null = 还没收到或不支持。和本机播放、标签页前后台无关。 */
  hostMute: boolean | null = null;
  hostMuteFailed = false;
  private hostMuteWanted: boolean;
  /** 音画同步开关（用户设置；实际只在播放声音时生效） */
  avSync = false;
  /** 对方能不能接本机的麦克风（hello 之后对方会说）；对方的版本旧、还没说时为 null：不显示麦克风 */
  micState: MicState | null = null;
  micDetail: string | null = null;
  /** 把本机麦克风发给对方（用户开关，默认关；实际只在当前查看的会话上发） */
  micEnabled = false;
  /** 本机采集不了麦克风的原因（用户再打开时清掉） */
  micError: MicError | null = null;
  /** 只属于本次连接；不写进设备偏好，不随重连恢复。 */
  cameraState: CameraState | null = null;
  cameraEnabled = false;
  cameraError: CameraError | null = null;
  screenState: CameraState | null = null;
  screenEnabled = false;
  private cameraGeneration = 0;
  private screenGeneration = 0;
  /** Specific device selected in local session (in-memory only; null = original default selection) */
  private micDevice: string | null = null;
  private cameraDevice: string | null = null;
  private cameraActive = false;
  private camera: CameraCapture | null = null;
  private cameraEntry: Promise<MediaCameraEntry> | null = null;
  private appWindowClass: typeof ApplicationWindow | null = null;
  /** 对方的防窥模式（hello 之后对方会说）；对方不支持、还没说时为 null：不显示这个开关 */
  privacyState: PrivacyState | null = null;
  privacyDetail: string | null = null;
  /** 提示防窥失败或只遮挡画面，用户无需打开菜单。单独提示，不覆盖其他问题。 */
  privacyWarning = false;
  inputProtectionWarning = false;
  /** 要防窥模式（开关）：重连时在连接选项里带上，对方就一直保持防窥。跟着对方说的状态变 */
  privacyWanted = false;
  virtualDisplay: VirtualDisplayStatus | null = null;
  virtualLayout: VirtualLayoutStatus | null = null;
  virtualLayoutConflict = false;
  /** 用户的选择和被控端的报告分开。每次连接只恢复一次，不用读回值覆盖偏好。 */
  private virtualDisplayChoice: VirtualDisplaySettings | null = null;
  private virtualLayoutChoice: VirtualMonitor[] = [];
  private restoreLayoutPending = false;
  private layoutRequested = false;
  private restoreDisplayPending = false;
  private stopDisplayFollow?: () => void;
  private displayFollowRevision = 0;
  /** 重连沿用被控端确认的宽高。是否跟随本机方向只在控制端保存。 */
  extensionState: ExtensionState | null = null;
  extension?: ExtensionChoice;
  extensionRotatable = false;
  extensionPositionSupported = false;
  extensionShared = false;
  /** 对方能不能接本机的手柄（hello 之后对方会说）；对方不能接（手机、版本旧）、还没说时为 null：不发手柄 */
  gamepadState: GamepadSupport | null = null;
  /** 对方插不上虚拟手柄的原因（英文技术信息） */
  gamepadDetail: string | null = null;
  /** 把本机的手柄插到对方电脑上（用户开关，默认开；实际只在正在操作的会话上） */
  gamepadEnabled = true;
  /** 对方复制的文件（网页版：等用户点下载，见 files.ts）；没有时为 null */
  remoteFiles: { clip: number; items: FileEntry[] } | null = null;
  private filesEntry: Promise<ClipboardFilesEntry> | null = null;
  private filesModule: ClipboardFilesEntry | null = null;
  /** 正在把对方复制的文件取下来：已经取了多少、一共多少（字节） */
  download: { done: number; total: number } | null = null;
  /** 音画同步统计（约每秒更新） */
  syncStats: AvSyncStats = { skewMs: null, videoDelayMs: 0, extraMs: 0 };
  retries = 0;
  /** 这个标签里连上过：之后重连凭证作废了（对方断开过所有控制端）就不再自动重连，见 connect */
  get transportEpoch() { return this.link?.transportEpoch; }
  private connectedOnce = false;
  /** Text chat for this desktop session (in memory only, not written to settings) */
  readonly liveChat: LiveChatState | null =
    sessionChatBuildEnabled()
      ? new LiveChatState({
        allowed: () => this.sessionChatAllowed(),
        send: (frame) => this.sendSessionChat(frame),
        sendConfirmed: (frame) => this.sendConfirmedChat(frame),
      })
      : null;
  private chatBinding: { sid: number; transport: number | undefined } | null = null;

  /** 连上了（第一次和每次重连）：记进我的设备 */
  onConnected: ((s: RemoteSession) => void) | null = null;
  /** 画质设置变了：记进我的设备，下次用同样的画质连 */
  onSettingsChange: ((s: RemoteSession) => void) | null = null;
  /** 按设备记住的偏好，只在对方报告 mac 平台时用于输入 */
  swapCtrlCommand = false;
  modifierMode?: ModifierMode;
  onInputSettingsChange: ((s: RemoteSession, intent?: "reset-modifier") => void) | null = null;
  onDisplaySettingsChange: ((patch: Pick<SavedDevice, "viewStyle" | "virtualDisplay" | "virtualLayout">) => void) | null = null;
  /** 系统快捷键只对本次连接生效（包括它的独立窗口），不影响其它电脑。 */
  shortcutMode: ShortcutMode = "fullscreen";

  /** 变化计数，供 React useSyncExternalStore 使用 */
  version = 0;
  private listeners = new Set<() => void>();

  /** 画面和声音（在 Worker 里） */
  private readonly view: MediaView;
  /** macOS 原生画面只占用主窗口的一个矩形。canvas 留在原位，继续负责布局和命中测试。 */
  private nativeRect: VideoRect | null = null;
  private nativeViewport = "";
  private nativeGeneration = 0;
  nativeAvailable = false;
  private nativePrepared = false;
  private nativeReadyAt?: number;
  private nativeFailures = 0;
  private nativeRetry?: ReturnType<typeof setTimeout>;
  private nativeTimeout?: ReturnType<typeof setTimeout>;
  metalFps: number | null = null;
  /** 最后向被控端请求的编码。与用户的偏好、被控端实际选中的编码都可能不同。 */
  private requestedCodec?: Codec;
  private requestedRivMask?: number;
  private rivDecoders: Codec[] = [];
  /** 每一路画面的 canvas（第 i 项是第 i 路，要看哪一路之前建好、交给 Worker） */
  private readonly canvases: HTMLCanvasElement[] = [];
  /** 每一路画面的 canvas 在哪个窗口里（第 i 项是第 i 路；null = 主窗口，见 placeCanvases） */
  private readonly canvasHome: (Popout | null)[] = [];
  /** 放到单独窗口里的显示器（按名字：对方插拔显示器时序号可能变）。正在打开、还没准备好的在 opening 里 */
  private readonly popouts = new Map<string, Detached>();
  private readonly opening = new Map<string, Popout>();
  /** 每一路画面的大小（像素） */
  private frames: { w: number; h: number }[] = [{ w: 16, h: 9 }];
  /**
   * 只看一个显示器时看哪个（同时看所有的时候它是第 0 路）：用户选的，还没选过时是对方开始时给的。按名字记着：
   * 对方插拔显示器时序号可能变
   */
  private wantName: string | null = null;
  /** Worker 最近报告的平均解码耗时、音画同步状态（随下一次 stats 事件显示） */
  private decodeMs = 0;
  private videoSync: AvSyncStats = { skewMs: null, videoDelayMs: 0, extraMs: 0 };
  private readonly attempt = new ConnectionAttempt();
  private qualityConnectionId: number | null = null;
  private qualityHello = false;
  private presetBaseline: QualitySettings | null = null;
  private disposed = false;
  private hiddenClosed?: () => void;
  private acknowledgedClose = false;
  pendingConnect?: PendingOpen;
  private retryTimer: number | undefined;
  /** 控制码（数字），用来认出 hostOnline 通知 */
  private readonly codeNum: number;
  /** 重连凭证：连上过就有，重连时带上（对方换了控制码就作废） */
  private resume: ResumeToken | null = null;
  /** 对方的端到端加密公钥：我的设备里记着的，或者第一次连上时记下的；之后只认它（对不上是 hostKeyChanged） */
  hostKey: string | null = null;
  /** 安全码（连上之后才有）：对方托盘里显示的是同一个 */
  safety: string | null = null;
  /** 下一次连接用的配对码（用户刚输入的），连上之后就不要了 */
  private pairing: string | null = null;
  /** 最近一次开始连接、最近一次收到对方上线通知的时刻 */
  private attemptAt = 0;
  private onlineAt = -1;


  // 声音：解码在 Worker 里，解出来的直接交给音频线程
  readonly audio = new AudioOutput((port) => this.view.setAudio(port));
  // 麦克风：音频线程采集到的直接交给 Worker 编码、发出去
  private mic: MicCapture | null = null;
  private micEntry: Promise<MediaMicEntry> | null = null;
  private foreground = false;
  /** 当前是否已让被控端发送声音 */
  private audioOn = false;
  private micOn = false;
  private micCapturing = false;
  private micCaptureAttempt?: symbol;
  /** 本机的手柄现在交给这个会话（GamepadHub 认它） */
  private gamepadClaimed = false;
  /** True while synchronously releasing the GamepadHub target. */
  private releasingGamepad = false;
  /** Whether the release path already enqueued ReleaseAll with rest events. */
  private gamepadReleaseSent = false;
  /** 这次连接里已经提示过对方接不了手柄 */
  private gamepadTold = false;
  /** 音画同步是否生效 */
  private syncOn = false;

  // 布局
  private hostEl: HTMLElement | null = null;
  private resizeObs: ResizeObserver | null = null;
  /** 画面的显示区域（设备像素）；还没挂到页面上时为 null */
  private viewport: { w: number; h: number } | null = null;
  /**
   * 最近告诉被控端的看哪几个显示器（view 命令的 streams，每一路带着按显示区域要的短边上限，见 updateView）；
   * 还没告诉过时为 null
   */
  private sentView: StreamView[] | null = null;
  private viewTimer: number | undefined;
  /** 最近一次想改显示区域要的大小的时刻（与 performance.now() 同一时基） */
  private viewAt = -Infinity;
  /** 最近告诉 Worker 的每一路画面的显示方式（见 sendLayout） */
  private sentLayouts: string[] = [];

  // 输入
  private interactive = false;
  private tabHidden = false;
  /** 新会话握手时还没加入标签列表，默认它会被选中。 */
  private mainVideo: VideoMode = store.get().consoleHidden ? "paused" : "active";
  private videoMode = this.mainVideo;
  private input: RemoteInput;
  /** 原始大小显示时画面跟着指针移动（只在主窗口：弹出窗口总是按窗口大小显示） */
  private readonly scroller = new ViewScroll(
    () => (this.nativeScale && this.zoom === 1 && !this.annotating && !this.input.relative && !this.input.gamePaused ? store.get().scrollStyle : "bar"),
    (at) => this.input.repoint(at),
    api.warpPointer,
  );

  // 光标
  private cursorRaw: CursorImage | null = null;
  /** 被控端按槽位缓存的光标形状（动画光标反复用到的那几帧，见 media.ts），只在一个会话里有效 */
  private cursorSlots = new Map<number, CursorImage>();
  private cursorVisible = true;
  /** 被控端的光标已经画在画面里了（软件光标）：鼠标照常用绝对坐标，本地光标显不显示看设置（store 的 localCursor） */
  private cursorInFrame = false;

  /**
   * `saved`：我的设备里记着的这台电脑。带着上次的重连凭证连，对方不在线时等它上线（见 [`open`]），
   * 连上之前标签上就显示它的名字
   */
  constructor(
    target: SessionTarget,
    code: string,
    settings: QualitySettings,
    saved?: SavedDevice,
    pairing?: string | null,
    mode: DesktopMode = "desktop",
    extension?: ExtensionChoice,
    vault = false,
  ) {
    this.server = target.server;
    this.link = target.link;
    this.vault = vault;
    this.initialMode = this.mode = mode;
    if (mode === "extension") {
      if (!extension) throw new Error("missing extension resolution");
      this.extension = extension;
    }
    this.audioEnabled = !this.application && store.get().playRemoteSound;
    this.hostMuteWanted = mode === "desktop" && saved?.autoHostMute === true;
    this.privacyWanted = !vault && mode === "desktop" && saved?.autoPrivacy === true;
    if (mode !== "desktop") this.clipboardSync = this.gamepadEnabled = false;
    this.code = code;
    this.codeNum = Number(code.replace(/\D/g, ""));
    this.settings = settings;
    if (saved) {
      this.resume = vault ? null : saved.resume;
      this.hostName = saved.name;
      this.hostOs = saved.os;
      this.hostKey = vault ? null : saved.hostKey ?? null;
      if (mode === "desktop" || mode === "viewOnly") {
        this.scaleMode = saved.viewStyle?.mode ?? "fit";
        this.zoom = saved.viewStyle?.mode === "native" ? saved.viewStyle.percent / 100 : 1;
        this.virtualDisplayChoice = saved.virtualDisplay ?? null;
        if (saved.virtualLayout && validVirtualLayout(saved.virtualLayout)) this.virtualLayoutChoice = saved.virtualLayout;
      }
    }
    if (this.canStoreMonitorLayout) {
      try {
        const storage = globalThis.localStorage;
        if (storage) this.monitorLayout = readMonitorLayout(storage, monitorLayoutKey(this.server, this.code));
      } catch {
        // Storage may be disabled by the WebView or browser.
      }
      if (this.monitorLayout) {
        const { mode, zoom, selected, all } = this.monitorLayout;
        this.scaleMode = mode;
        this.zoom = mode === "native" ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom)) : 1;
        this.wantName = selected;
        this.allDisplays = all;
        this.layoutRestorePending = api.kind === "desktop";
        this.initialWebLayoutPending = api.kind === "web";
      }
    }
    this.pairing = vault ? null : pairing ?? null;
    this.screen = document.createElement("div");
    this.screen.className = "remote-screen";
    this.screen.tabIndex = 0;
    const first = this.newCanvas(null);
    this.canvases.push(first);
    this.canvasHome.push(null);
    this.view = this.link.view(first, {
      nativeVideo: (generation, status) => this.nativeStatus(generation, status),
      screenOutput: (generation, state) => this.onScreenStatus(generation, state),
      size: (stream, w, h, firstSeq) => {
        if (this.application && (!this.appWindow || this.disposed || this.state !== "live" || stream !== 0 || firstSeq === undefined || firstSeq !== this.appFirstSeq)) return;
        this.frames[stream] = { w, h };
        if (stream === 0) this.viewerFrame = true;
        this.layout();
        const appReady = this.application && !this.appReady;
        if (appReady) this.appReady = true;
        if (appReady || (stream === 0 && this.canFitViewer)) this.emit();
      },
      cursor: (pkt) => this.onCursor(pkt),
      undecodable: (codec, rivVideo) => this.onUndecodable(codec, rivVideo),
      rivDecoders: (codecs) => {
        this.rivDecoders = codecs;
        if (this.settings.codec === "riv") this.refreshCodec();
      },
      recovered: () => this.videoRecovered(),
      stats: (decodeMs, sync) => {
        if (!this.nativeRect) this.decodeMs = decodeMs;
        this.videoSync = sync;
      },
    });
    this.input = this.newInput(this.screen, (x, y) => this.locate(x, y));
    if (this.application) this.renewAppInput = () => {
      const previous = this.input;
      this.input = this.newInput(this.screen, (x, y) => this.locate(x, y));
      previous.dispose();
      this.input.setMode(previous.mode, false);
      this.input.interactive = this.interactive && !this.annotating;
      const root = this.hostEl?.closest<HTMLElement>(".session-view");
      if (root && store.get().softwareCursor) this.input.cursor.attach(root);
      this.applyCursor();
    };
    this.swapCtrlCommand = saved?.swapCtrlCommand ?? false;
    if (modifierEnabled && isModifierMode(saved?.modifierMode)) {
      this.modifierMode = saved.modifierMode;
    }
    this.input.setMode(mode === "desktop" ? saved?.mouse ?? "auto" : "desktop", false);
    this.audio.onClock = (hostUs, localMs, appliedMs) => this.view.audioClock(hostUs, localMs, appliedMs);
    this.audio.onUnsupported = () => {
      this.notice = { kind: "noOpus" };
      this.setAudioEnabled(false);
    };
    if (this.application) void this.appRemote().catch(() => {});
    if (api.kind === "web" && !this.application) void this.clipboardFiles().catch(() => {});
  }

  private clipboardFiles(): Promise<ClipboardFilesEntry> {
    return (this.filesEntry ??= loadModuleEntry<ClipboardFilesEntry>("clipboard.files").then((entry) => {
      this.filesModule = entry;
      return entry;
    }));
  }

  private appRemote(): Promise<AppRemoteEntry> {
    return loadModuleEntry<AppRemoteEntry>("app.remote").then((entry) => {
      this.appWindowClass = entry.ApplicationWindow;
      return entry;
    });
  }

  private micEntryPromise(): Promise<MediaMicEntry> {
    return (this.micEntry ??= loadModuleEntry<MediaMicEntry>("media.mic").then((entry) => {
      const mic = new entry.MicCapture((port) => this.view.setMic(port));
      mic.onEnded = (error) => this.micFailed(error);
      this.mic = mic;
      return entry;
    }));
  }

  private cameraEntryPromise(): Promise<MediaCameraEntry> {
    return (this.cameraEntry ??= loadModuleEntry<MediaCameraEntry>("media.camera").then((entry) => {
      this.camera = new entry.CameraCapture(
        (generation, port) => this.view.setCamera(generation, port),
        (error) => {
          this.cameraError = error;
          this.cameraDevice = null;
          this.cameraActive = false;
          this.setCameraEnabled(false);
        },
      );
      return entry;
    }));
  }

  private startCamera(generation: number): void {
    const run = (camera: CameraCapture) => {
      if (!this.cameraEnabled || generation !== this.cameraGeneration || !this.foreground || this.sid === null ||
          !this.peripheralApproved("media.camera")) return;
      const deviceId = this.cameraDevice;
      if (deviceId !== null && (!this.selectedCaptureAllowed() || this.cameraState !== "streaming")) return;
      this.cameraActive = true;
      const started = deviceId === null ? camera.start(generation) : camera.start(generation, deviceId);
      if (started && typeof started.catch === "function") void started.catch(() => {});
    };
    if (this.camera) {
      run(this.camera);
      return;
    }
    void this.cameraEntryPromise().then(() => {
      if (this.camera) run(this.camera);
    }).catch(() => {});
  }

  private stopCamera(): void {
    const selected = this.cameraActive && this.cameraDevice !== null;
    this.cameraActive = false;
    this.camera?.stop();
    if (selected) {
      this.cameraDevice = null;
      this.cameraEnabled = false;
    }
  }

  /** When a specific (non-default) device is selected: only use it in an active foreground desktop session without pending/locked/view-only or input protection */
  private selectedCaptureAllowed(): boolean {
    return !this.disposed && this.state === "live" && this.sid !== null && !this.pendingConnect
      && this.mode === "desktop" && this.foreground && !this.tabHidden
      && !this.viewOnly && !this.viewOnlyPending && this.viewOnlyLocked !== true
      && !this.inputProtectionWarning;
  }

  /** Session replaced or reconnected: the specific selected device is invalidated (cannot silently reuse previous grants), and capture stops */
  private resetSelectedMedia(): boolean {
    let changed = false;
    if (this.micDevice !== null) {
      changed = true;
      this.micDevice = null;
      this.micEnabled = false;
      this.micCapturing = false;
      this.micOn = false;
      this.micCaptureAttempt = undefined;
      this.mic?.stop();
    }
    if (this.cameraDevice !== null) {
      changed = true;
      this.cameraDevice = null;
      this.cameraEnabled = false;
      this.cameraActive = false;
      this.camera?.stop();
    }
    return changed;
  }

  /** Input protection triggered: capture on selected device failed, device selection cleared */
  private dropProtectedSelections(): void {
    if (!this.inputProtectionWarning) return;
    this.micDevice = null;
    if (this.cameraDevice !== null) {
      this.cameraDevice = null;
      if (this.cameraEnabled) this.setCameraEnabled(false);
      else {
        this.cameraActive = false;
        this.camera?.stop();
      }
    }
  }

  /** Bind an input surface to its application selection. */
  private newInput(screen: HTMLElement, locate: Locate, mounted = () => !this.canvasHome[0]) {
    const owner = this.applicationOwner();
    const current = (): boolean => !owner || (owner() && mounted() && (screen !== this.screen || this.input === input));
    const connected = () => this.canSendInput() && current() && (!owner || this.appInteractive);
    const input = new RemoteInput(
      screen,
      connected,
      (events) => {
        if (!connected()) return;
        const typed = this.pendingTypedText;
        if (screen === this.screen && typed && this.typedTextConnection(typed.toolbar) !== typed.connection) {
          events = events.filter((event) => event.type !== "text");
          if (!events.length) return;
        }
        if (this.annotating) {
          if (!events.some((e) => e.type === "releaseAll")) return;
          events = [{ type: "releaseAll" }];
        }
        if (this.sid !== null) this.command({ cmd: "input", sid: this.sid, events });
      },
      locate,
      this.application ? t("apps.input") : undefined,
    );
    input.allowGame = !this.application;
    input.onModeChange = () => {
      if (!current()) return;
      this.applyCursor();
      this.emit();
    };
    input.shouldSwapCtrlCommand = () => this.effectiveModifierSwap;
    input.shouldSyncCapsLock = () => this.hostPlatform === "windows" && !this.application;
    input.onReleaseAll = () => {
      if (current() && this.gamepadClaimed) gamepads.resync(this);
    };
    input.onMouseMode = (mode) => {
      if (owner && !connected()) return;
      for (const other of this.inputs) if (other !== input && other.mode !== mode) other.setMode(mode, false);
      this.pushSettings();
      this.emit();
      this.onInputSettingsChange?.(this);
    };
    if (api.kind === "web" && !this.application) {
      input.onPaste = (e) => {
        if (!this.filesModule) void this.clipboardFiles().catch(() => {});
        const files = this.filesModule?.LocalFiles.fromDataTransfer(e.clipboardData) ?? null;
        if (files && this.offerFiles(files)) e.preventDefault();
      };
    }
    return input;
  }

  private get inputs(): RemoteInput[] {
    return [this.input, ...[...this.popouts.values()].map((d) => d.input)];
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  /** Optional lazy set so tests constructing via Object.create stay isolated. */
  private presentationListeners?: Set<() => void>;
  private ownPresentationListeners() {
    return Object.prototype.hasOwnProperty.call(this, "presentationListeners")
      ? this.presentationListeners : undefined;
  }
  subscribePresentation(listener: () => void): () => void {
    let listeners = this.ownPresentationListeners();
    if (!listeners) {
      listeners = new Set();
      this.presentationListeners = listeners;
    }
    listeners.add(listener);
    return () => { listeners!.delete(listener); };
  }
  private publishPresentation() {
    const listeners = this.ownPresentationListeners();
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Trusted monitoring must not interrupt native status handling.
      }
    }
  }
  getVersion = () => this.version;

  private emit() {
    const chat = this.chatBinding;
    if (chat != null && (chat.sid !== this.sid || chat.transport !== this.transportEpoch || this.chatRevoked())) {
      this.clearLiveChat();
    } else if (!this.sessionChatAllowed()) {
      // When state is temporarily unavailable (e.g. hello not yet received), drop only old history and keep the current connection binding.
      this.liveChat?.reset();
    }
    this.reconcileViewerFit();
    this.syncPopoutInput();
    this.version++;
    for (const l of this.listeners) l();
  }

  /** 建立连接。首次连接失败会抛出错误。 */
  async start(): Promise<void> {
    if (this.hiddenClosed || this.disposed) return;
    const gen = this.attempt.begin(), pending: PendingOpen = this.pendingConnect = {};
    this.viewerFrame = false;
    this.clearQualityConnection();
    this.qualityReports = null;
    // Fence late events from previous connection attempts.
    const onEvent = (ev: SessionEvent) => {
      if (this.attempt.accepts(gen) && (!this.hiddenClosed || ev.type === "closed")) this.onEvent(ev);
    };
    this.hostPlatform = null;
    this.viewOnlyLocked = null;
    this.viewOnlyPending = false;
    this.annotationGeneration = 0;
    this.annotating = false;
    this.stats = initialStats();
    this.lastFpsSequence = 0;
    this.clearLiveChat();
    if (this.application) this.clearApplication();
    this.cursorSlots.clear();
    this.notice = null;
    this.audioError = null;
    this.hostMute = null;
    this.hostMuteFailed = false;
    this.micState = null;
    this.micDetail = null;
    this.micOn = false;
    if (this.resetSelectedMedia()) this.emit();
    this.cameraState = this.cameraError = this.screenState = null;
    this.privacyState = this.privacyDetail = null;
    this.privacyWarning = this.inputProtectionWarning = false;
    this.extensionState = null;
    this.resetVirtualDisplays();
    this.extensionRotatable = this.extensionShared = false;
    this.extensionPositionSupported = false;
    this.gamepadState = null;
    this.gamepadDetail = null;
    this.gamepadTold = false;
    this.syncGamepads();
    this.attemptAt = performance.now();
    let info;
    const sent = this.effectiveSettings();
    this.requestedCodec = sent.codec;
    this.requestedRivMask = sent.rivVideoMask;
    const audio = this.audioEnabled && this.foreground;
    const view = this.extension ? [] : this.wantedView();
    this.placeCanvases(view.map((v) => v.display));
    this.sentView = null;
    const clipboard = !this.viewOnly && this.clipboardSync;
    try {
      this.qualityReports = {
        selectedCodec: this.settings.codec,
        requestedCodec: sent.codec,
        requestedFps: sent.fps,
        receivedFps: null,
        presentedFps: null,
        encoderCodec: null,
        hostCodecs: undefined,
      };
      info = await this.link.connect(
        this.code,
        {
          resume: this.vault ? null : this.resume,
          hostKey: this.vault ? null : this.hostKey,
          pairing: this.vault ? null : this.pairing,
          settings: sent,
          route: store.get().route,
          audio,
          view,
          privacy: !this.vault && this.mode === "desktop" && this.privacyWanted,
          ...(this.extension && {
            extension: { width: this.extension.width, height: this.extension.height },
            extensionPosition: this.extension.position ?? "right",
          }),
          ...(this.viewOnly && { viewOnly: true }),
          ...(this.application && { application: true }),
        },
        this.view, onEvent, clipboard, this.vault,
      );
    } catch (e) {
      // A Closed event already decided whether to retry. An old failure must
      // not overwrite that decision, or restart a deliberately declined call.
      if (!this.attempt.accepts(gen) || this.disposed) return;
      this.invalidateFrameRates();
      this.qualityReports = null;
      this.fileTransferState = null;
      this.captureApprovalState = null;
      throw e;
    } finally {
      this.attempt.finish(gen);
      if (this.pendingConnect === pending) this.pendingConnect = undefined;
      pending.finish?.(info?.sid);
      if (pending.retry && !pending.finish) void Promise.resolve().then(() => this.retryNow());
    }
    if (!this.attempt.accepts(gen) || this.disposed) {
      if (!pending.finish) this.command({ cmd: "disconnect", sid: info.sid });
      return;
    }
    this.acknowledgedClose = false;
    this.sid = info.sid;
    this.chatBinding = { sid: info.sid, transport: this.transportEpoch };
    this.connectedOnce = true;
    if (this.hiddenClosed) return;
    this.resume = this.vault ? null : info.resume;
    if (this.hostKey !== null && this.hostKey !== info.hostKey) {
      this.modifierMode = undefined;
    }
    this.hostKey = this.vault ? null : info.hostKey;
    this.safety = info.safety;
    this.pairing = null;
    this.qualityConnectionId = nextQualityConnection++;
    this.nativeFailures = 0;
    if (clipboard && this.viewOnly) this.command({ cmd: "clipboardSync", sid: info.sid, enabled: false });
    this.hostName = info.hostName;
    this.hostOs = info.hostOs;
    this.retries = 0;
    this.closedReason = null;
    // 连接过程中设置变了（例如 Hello 先到，换了编码格式，那时还没有 sid 发不出去）：重发
    const current = this.effectiveSettings();
    if (!sameQuality(current, sent)) {
      this.pushSettings();
      if (sent.videoPaused && !current.videoPaused) this.view.requestKeyframe();
    }
    // 看哪几个显示器：对方按握手里的开始（空的是主显示器）。Hello 先到了的话，现在想看的可能已经不一样了
    if (view.length) this.sentView = view;
    this.restorePendingMonitorWindows();
    this.updateView(true);
    // 对方已经按握手里说的开始（或者没有开始）发声音；连接期间变了（例如切换了标签）再告诉对方
    this.audioOn = audio;
    if (audio) this.audio.enable();
    this.applySyncState();
    this.syncAudio();
    // 静音能力可能比 connect 的返回值先到，拿到 sid 才能恢复请求。
    if (this.hostMute === false && this.hostMuteWanted) this.setHostMute(true);
    this.syncVirtualDisplay();
    this.emit();
    this.onConnected?.(this);
  }

  /**
   * 连一次。重连凭证作废了（服务器回答 kicked：对方断开过所有控制端，或者换了控制码）就丢掉它：
   * 还没连上过（从我的设备打开、等对方上线时）就用控制码直接连；连上过就不再自动重连（抛出 kicked，见 GIVE_UP）。
   */
  private async connect(): Promise<void> {
    try {
      await this.start();
    } catch (e) {
      if (this.vault || toProblem(e).kind !== "kicked" || this.resume === null || this.disposed) throw e;
      this.resume = null;
      if (this.connectedOnce || this.hiddenClosed) throw e;
      await this.start();
    }
  }

  /**
   * 第一次连接。带着重连凭证（我的设备里保存的）时，对方不在线不算失败：
   * 进入"等待对方上线"，对方一上线就连上（和断线后等对方一样）。其它失败照样抛出。
   *
   * 凭证作废了服务器回答的是 kicked（connect 已经改用控制码连过了），不是 hostOffline：
   * 所以对方不在线时不用再拿控制码试一次——那样会算一次猜错，占掉这个 IP 的额度
   */
  async open(): Promise<void> {
    try {
      await this.connect();
    } catch (e) {
      const p = toProblem(e);
      // Vault first pairing never waits or retries: the caller sees the closed error.
      if (this.vault || this.disposed || (p.kind !== "hostOffline" && !NO_SERVER.has(p.kind))) throw e;
      this.scheduleRetry(p);
    }
  }

  /** 重连凭证（连上过才有）：记进我的设备，下次对方不在线时可以等它 */
  get resumeToken(): ResumeToken | null {
    return this.resume;
  }

  /**
   * 会话断了 / 重连失败之后：按原因决定什么时候再试。
   *
   * 重连都带着凭证，服务器不会把它们当成猜控制码，对方不在线时回答 hostOffline 并在对方上线时通知，
   * 所以等对方的时候不用反复尝试，也不限次数。
   */
  private scheduleRetry(reason: Problem | null) {
    if (this.disposed || this.hiddenClosed) return;
    this.invalidateMonitorConnection();
    this.clearQualityConnection();
    this.qualityReports = null;
    this.sid = null;
    if (this.micDevice !== null) {
      this.micDevice = null;
      this.micEnabled = false;
    }
    this.clearLiveChat();
    this.stopUsbVideo();
    this.syncAudio();
    this.syncMic();
    this.syncGamepads();
    this.closedReason = reason;
    clearTimeout(this.retryTimer);
    // Vault first pairing has no automatic retry, waiting or reconnect state.
    if (this.vault) {
      this.state = "closed";
      return this.emit();
    }
    const kind = reason?.kind;
    let delay: number;
    if (kind === "hostOffline") {
      this.state = "waiting";
      this.retries = 0;
      // 上线通知和 connect 的回答不走同一条通道，可能先到：这次连接开始之后收到过通知就马上再试
      delay = this.onlineAt >= this.attemptAt ? 0 : WAIT_CHECK_MS;
    } else if (kind && GIVE_UP.has(kind)) {
      this.state = "closed";
      return this.emit();
    } else if (kind && NO_SERVER.has(kind)) {
      this.state = "reconnecting";
      delay = NO_SERVER_RETRY_MS;
    } else {
      if (this.retries >= MAX_RETRIES) {
        this.state = "closed";
        return this.emit();
      }
      this.state = "reconnecting";
      delay = Math.min(1000 * 2 ** Math.min(this.retries, 3), 8000);
      this.retries++;
    }
    this.emit();
    if (!this.hiddenClosed && !this.disposed) this.retryTimer = window.setTimeout(() => this.retryNow(), delay);
  }

  private retryNow() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.vault || this.disposed || this.hiddenClosed || this.attempt.attempting) return;
    // Closed can invalidate an attempt before its reply delivers a late SID.
    if (this.pendingConnect) {
      this.pendingConnect.retry = true;
      return;
    }
    this.connect().catch((e) => this.scheduleRetry(toProblem(e)));
  }

  /** 服务器通知：控制码为 `code` 的被控端重新上线了 */
  hostOnline(code: number) {
    if (this.vault || code !== this.codeNum || this.disposed) return;
    this.onlineAt = performance.now();
    if (this.state === "waiting") this.retryNow();
  }

  /** 与服务器（重新）连上了：服务器不记得断线前谁在等谁，在等的会话马上再试一次 */
  serverConnected() {
    if (this.vault) return;
    const kind = this.closedReason?.kind;
    if (this.state === "waiting" || (this.state === "reconnecting" && kind && NO_SERVER.has(kind))) this.retryNow();
  }

  /**
   * 带着用户输入的配对码重新连：对方要求配对（pairingRequired / pairingFailed），或者对方的身份变了
   * （hostKeyChanged，用户确认是对方重装了）。配对码认的就是对方，连上之后记下对方现在的公钥；
   * 身份变了不能不验证就换成新的：hostKeyChanged 服务器也伪造得出来（见 rete_proto::handshake 的"身份"）
   */
  pairWith(pairing: string) {
    if (this.vault) return;
    this.pairing = pairing.replace(/\D/g, "");
    this.reconnect();
  }

  /** 手动重连（关闭状态下） */
  reconnect() {
    if (this.vault || this.disposed || this.hiddenClosed) return;
    this.clearLiveChat();
    this.invalidateMonitorConnection();
    this.clearQualityConnection();
    if (!this.attempt.attempting) this.qualityReports = null;
    this.retries = 0;
    this.state = "reconnecting";
    this.emit();
    this.retryNow();
  }
  requestHiddenDisconnect(confirm: () => void) {
    this.hiddenClosed = confirm;
    clearTimeout(this.retryTimer);
    const unopened = () => this.connectedOnce === false && this.sid === null && this.state !== "live"
      && !this.pendingConnect && !this.attempt.attempting;
    return disconnectParked(this, this.link, confirm, () => this.acknowledgedClose, () => this.disposed, unopened);
  }
  dispose() {
    this.disposed = true;
    this.invalidateMonitorConnection();
    this.clearQualityConnection();
    this.qualityReports = null;
    this.stopNative();
    this.annotating = false;
    this.annotationGeneration = 0;
    if (this.micDevice !== null) {
      this.micDevice = null;
      this.micEnabled = false;
    }
    this.stopUsbVideo();
    this.resetVirtualDisplays();
    this.attempt.invalidate();
    clearTimeout(this.retryTimer);
    this.input.dispose();
    this.view.dispose();
    clearTimeout(this.viewTimer);
    if (this.sid !== null) this.command({ cmd: "disconnect", sid: this.sid });
    this.sid = null;
    this.clearLiveChat();
    this.inputProtectionWarning = false;
    this.state = "closed";
    this.audio.disable();
    this.syncMic();
    this.syncGamepads();
    this.detach();
    for (const name of [...this.popouts.keys()]) this.dropPopout(name);
    for (const p of this.opening.values()) p.close();
    this.opening.clear();
    this.emit();
  }
  private onEvent(ev: SessionEvent) {
    switch (ev.type) {
      case "hello": {
        const newConnection = this.state !== "live";
        this.qualityHello = true;
        if (this.qualityReports) this.qualityReports.hostCodecs = ev.codecs?.slice();
        this.state = "live";
        this.hostName = ev.hostname;
        this.hostOs = ev.os;
        this.hostPlatform = ev.platform;
        // 手机点的是触屏，没有鼠标模式（工具栏也不显示）：一律按自动
        if ((ev.platform === "android" || ev.platform === "ios") && this.input.mode !== "auto") {
          for (const input of this.inputs) input.setMode("auto", false);
          this.pushSettings();
        }
        this.hostActions = ev.actions;
        // iPhone / iPad 只能看（iOS 不允许别的应用注入触摸）：说一声，免得以为是出了问题
        if (ev.platform === "ios") {
          this.viewOnlyLocked = true;
          this.applyViewOnly(true, newConnection);
        }
        this.hostVersion = ev.version;
        this.maxStreams = Math.max(1, ev.maxStreams ?? 1);
        if (!this.application) this.setShown(ev.displays, ev.current, ev.shown, newConnection);
        this.hostCodecs = ev.codecs;
        this.fitCodec();
        this.layout();
        this.updateView();
        this.syncVirtualDisplay();
        break;
      }
      case "displays":
        if (this.application) return;
        // 对方补上了显示器（虚拟显示器）、插回了显示器：撤下"没有显示器"
        if (ev.displays.length > 0 && this.notice?.kind === "noDisplays") this.notice = null;
        this.setShown(ev.displays, ev.current, ev.shown);
        this.layout();
        // 同时看所有显示器时：对方插上了新的显示器也要看
        this.updateView();
        break;
      case "applications":
        if (!this.application) return;
        this.onApplications(ev);
        break;
      case "stats":
        this.stats = {
          fps: ev.fps,
          fpsSequence: ev.fpsSequence,
          fpsIntervalMs: this.receiveFrameRate(ev),
          fpsIntervalStartUs: ev.fpsIntervalStartUs,
          rttSequence: ev.rttSequence,
          kbps: ev.kbps,
          rttMs: ev.rttMs,
          width: ev.width,
          height: ev.height,
          decodeMs: this.decodeMs,
          direct: ev.direct,
          route: ev.route,
        };
        this.syncStats = this.videoSync;
        break;
      case "encoder":
        // 工具栏、画质面板显示的是第 0 路画面的编码器（各路的画质设置一样）
        if ((ev.stream ?? 0) !== 0) return;
        this.watermarkBinding = null;
        if (!this.encoder || this.encoder.codec !== ev.codec || this.encoder.name !== ev.name ||
            this.encoder.hardware !== ev.hardware || this.encoder.width !== ev.width || this.encoder.height !== ev.height) {
          this.invalidateFrameRates(!!this.encoder && (this.lastFpsSequence > 0 || !!this.qualityReports?.encoderCodec));
        }
        if (this.qualityReports && (!this.application || this.appWindow)) {
          this.qualityReports.encoderCodec = ev.codec;
        }
        this.encoder = { codec: ev.codec, name: ev.name, hardware: ev.hardware, width: ev.width, height: ev.height };
        break;
      case "viewOnly":
        if (this.application || this.extension) return;
        this.viewOnlyLocked = ev.locked || this.hostPlatform === "ios";
        this.viewOnlyPending = false;
        this.applyViewOnly(ev.on || this.viewOnlyLocked);
        break;
      case "annotation":
        if (this.mode !== "desktop") return;
        this.annotationGeneration = ev.generation;
        if (!ev.generation) this.setAnnotating(false);
        break;
      case "hostMute": {
        if (this.viewOnly || this.application) return;
        const first = this.hostMute === null;
        this.hostMute = ev.on;
        this.hostMuteFailed = ev.failed;
        if (first && this.hostMuteWanted && !ev.on) this.setHostMute(true);
        else this.hostMuteWanted = ev.on;
        break;
      }
      case "mic":
        if (this.viewOnly) return;
        this.micState = ev.state;
        this.micDetail = ev.detail;
        if (ev.detail === INPUT_PROTECTION_REQUIRED_DETAIL) {
          this.micEnabled = false;
          this.micDevice = null;
          this.inputProtectionWarning ||= this.privacyState !== "on";
          this.dropProtectedSelections();
        }
        this.syncMic();
        break;
      case "camera":
        if (this.mode !== "desktop") return;
        if (ev.generation === 0) {
          if (!this.cameraEnabled && ev.state === "available") this.cameraState = ev.state;
          break;
        }
        // 迟到的 Ready / Streaming 绝不能自行打开本机摄像头。
        if (!this.cameraEnabled || ev.generation !== this.cameraGeneration || !this.foreground || this.sid === null) return;
        if (this.cameraState === ev.state) return;
        this.cameraState = ev.state;
        if (ev.state === "streaming") this.startCamera(ev.generation);
        else if (ev.state === "ready") this.stopCamera();
        else this.setCameraEnabled(false);
        break;
      case "privacy": {
        if (this.mode !== "desktop") return;
        const requested = this.privacyState === null && this.privacyWanted;
        this.privacyState = ev.state;
        this.privacyDetail = ev.detail === INPUT_PROTECTION_REQUIRED_DETAIL ? null : ev.detail;
        this.inputProtectionWarning = reportsInputProtectionRequired(ev.state, ev.detail)
          || (ev.state !== "on" && this.micDetail === INPUT_PROTECTION_REQUIRED_DETAIL);
        if (this.inputProtectionWarning) this.dropProtectedSelections();
        if (this.inputProtectionWarning && (this.micEnabled || this.micCapturing || this.micOn)) {
          this.micEnabled = false;
          this.syncMic();
        }
        this.privacyWanted = ev.state === "on" || ev.state === "screenOnly" || ev.state === "starting";
        this.privacyWarning = !this.inputProtectionWarning && ((requested && !this.privacyWanted)
          || ev.state === "screenOnly" || ev.state === "failed" || (ev.state === "unavailable" && !!this.privacyDetail));
        if (this.privacyWanted) this.setAnnotating(false);
        break;
      }
      case "virtualDisplay":
        if (this.viewOnly || this.application) return;
        this.viewerFit?.reportDisplay(ev.status);
        this.syncVirtualDisplay(ev.status);
        break;
      case "virtualLayout":
        if (this.mode !== "desktop") return;
        this.layoutRequested = false;
        this.virtualLayout = ev.status;
        if (this.restoreLayoutPending && ev.status?.monitors.length
          && !sameLayoutSettings(this.virtualLayoutChoice, ev.status.monitors)) {
          this.virtualLayoutConflict = true;
        }
        this.viewerFit?.reportLayout(ev.status);
        this.syncVirtualDisplay(ev.status ? this.virtualDisplay : null);
        break;
      case "extension": {
        if (!this.extension) return;
        this.extensionState = ev.state;
        this.extensionShared = !!ev.shared;
        this.extensionRotatable = typeof ev.landscape === "boolean" && !ev.shared;
        this.extensionPositionSupported = ev.position !== undefined;
        if (ev.state === "on" && ev.position) {
          this.extension = { ...this.extension, position: ev.position };
        }
        if (typeof ev.landscape === "boolean") {
          this.extension = { ...this.extension, ...oriented(this.extension, ev.landscape) };
        }
        this.applyCursor();
        break;
      }
      case "gamepad": {
        if (this.viewOnly) return;
        const could = this.gamepadSendable;
        this.gamepadState = ev.state;
        this.gamepadDetail = ev.detail;
        // 刚能接（例如对方刚装好驱动）：把手柄现在的样子完整地发一遍，之前没发出去的也在里面
        if (!could && this.gamepadSendable) {
          if (this.notice?.kind === "gamepadUnavailable") this.notice = null;
          if (this.gamepadClaimed) gamepads.resync(this);
        }
        this.syncGamepads();
        break;
      }
      case "rumble":
        if (this.viewOnly) return;
        gamepads.rumble(this, ev.pad, ev.large, ev.small);
        return;
      case "clipboardFiles":
        if (this.viewOnly) return;
        this.remoteFiles = { clip: ev.clip, items: ev.items };
        break;
      case "fileError":
        this.notice = { kind: "fileError", name: ev.name, error: ev.error };
        break;
      case "fileTransfer": {
        if (typeof ev.filesManager !== "boolean" || typeof ev.clipboardFiles !== "boolean") {
          // A malformed payload fails closed rather than keeping a stale approval.
          this.fileTransferState = null;
          break;
        }
        this.fileTransferState = { filesManager: ev.filesManager, clipboardFiles: ev.clipboardFiles };
        break;
      }
      case "captureApproval": {
        // Fail closed on any late notice that is no longer eligible.
        this.captureApprovalState = null;
        if (!this.captureApprovalAllowed()) break;
        const valid = ev.approved === true &&
          Number.isSafeInteger(ev.display) && ev.display >= 0 && ev.display <= 0xff &&
          Number.isSafeInteger(ev.surface) && ev.surface >= 0 && ev.surface <= 0xffffffff &&
          Number.isSafeInteger(ev.grant) && ev.grant >= 1 && ev.grant <= 0xffff;
        // Approval is pinned to the surface epoch it arrived on; display swaps,
        // canvas replacement, and reconnects rotate that object, while
        // view-only transitions and revocation clear state so an old notice
        // cannot relabel a new surface.
        this.captureApprovalState = valid
          ? Object.freeze({ display: ev.display, surface: ev.surface, grant: ev.grant, surfaceEpoch: this.surfaceEpochValue })
          : null;
        break;
      }
      case "peripheral": {
        const parsed = peripheralEventState(ev);
        if (!parsed) {
          // Malformed peripheral state fails closed and releases local devices.
          this.setPeripheralStates({});
          break;
        }
        if (this.peripheralStates?.[parsed.module] !== parsed) {
          const next: Partial<Record<PeripheralModule, PeripheralState>> = { ...(this.peripheralStates ?? {}) };
          next[parsed.module] = parsed;
          this.setPeripheralStates(next);
        }
        break;
      }
      case "notice": {
        const n = ev.notice;
        if (this.viewOnly && n.kind === "missingPermissions" && n.input && !n.screen) return;
        if (n.kind === "captureRecovered" || n.kind === "audioRecovered") {
          // 对方的问题自己恢复了：撤下对应的提示（别的提示不动）
          if (n.kind === "audioRecovered") this.audioError = null;
          if (this.notice?.kind === RECOVERS[n.kind]) this.notice = null;
        } else if (n.kind === "missingPermissions" && !n.screen && !n.input) {
          // 对方把权限都打开了：撤下之前的权限提示
          if (this.notice?.kind === "missingPermissions" || this.notice?.kind === "androidNoInput") this.notice = null;
        } else if (n.kind === "missingPermissions" && this.hostPlatform === "android") {
          // 对方是手机：缺的是 Rete 的"远程操作"（无障碍服务），不是 Mac 的系统权限
          this.notice = { kind: "androidNoInput" };
        } else if (n.kind === "awdl" && !n.active) {
          if (this.notice?.kind === "awdl") this.notice = null;
        } else if (n.kind === "awdl" || n.kind === "windowsToGo" || n.kind === "audioFailed") {
          // 关闭的是黄条，不是声音菜单里的实时状态。
          if (n.kind === "audioFailed") this.audioError = n.detail;
          if ((!this.notice || this.notice.kind === n.kind) && !this.dismissedTips.has(n.kind)) this.notice = n;
        } else {
          this.notice = n;
        }
        break;
      }
      case "sessionChat": {
        if (!this.sessionChatAllowed()) {
          const bound = this.chatBinding;
          if (bound != null && (bound.sid !== this.sid || bound.transport !== this.transportEpoch || this.chatRevoked())) {
            this.clearLiveChat();
          }
          return;
        }
        this.liveChat?.receive(ev.frame);
        return;
      }
      case "watermark": {
        if (!this.watermarkLive() || this.sid === null || this.qualityConnection === null) {
          this.watermarkBinding = null;
          break;
        }
        if (ev.report === null) {
          this.watermarkBinding = null;
          break;
        }
        const report = validWatermarkReport(ev.report);
        if (!report || report.display !== this.currentDisplay || this.shown.length !== 1 ||
            this.shown[0] !== this.currentDisplay) {
          this.watermarkBinding = null;
          break;
        }
        const receivedAt = this.watermarkReceiptWallNow();
        const expiresAt = receivedAt + report.ttlMs;
        if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || !Number.isSafeInteger(expiresAt)) {
          this.watermarkBinding = null;
          break;
        }
        this.watermarkBinding = {
          report,
          evidence: Object.freeze({
            source: "host",
            applied: report.applied,
            // Preserve host observation time for display, but bind expiry to
            // the client's own receipt clock so host skew cannot expire or
            // invalidate a fresh report.
            observedAt: report.observedAt,
            receivedAt,
            expiresAt,
            organization: report.organization,
            sessionReference: report.sessionReference,
            display: report.display,
            generation: report.generation,
            frame: report.frame,
            trace: report.trace,
            proof: "encoderAccepted",
          }),
          sid: this.sid,
          transportEpoch: this.transportEpoch,
          qualityConnection: this.qualityConnection,
          surfaceEpoch: this.surfaceEpoch,
        };
        break;
      }
      case "hostPower":
        this.applyHostPowerEvent(ev);
        break;
      case "hostPowerResult":
        this.applyHostPowerResult(ev);
        return;
      case "closed":
        if (this.disposed) return;
        this.clearLiveChat();
        this.inputProtectionWarning = false;
        this.clearQualityConnection();
        this.qualityReports = null;
        this.stopNative({ restoreCodec: false });
        this.annotationGeneration = 0;
        this.annotating = false;
        this.resetVirtualDisplays();
        this.attempt.invalidate();
        clearTimeout(this.retryTimer);
        for (const input of this.inputs) input.reset();
        // 后台标签没有主画面重新挂载触发布局。独立窗口也要马上恢复系统指针，
        // 下次连接收到新形状前不能再用上一台主机的图像或隐藏状态。
        this.cursorRaw = null;
        this.cursorVisible = true;
        this.cursorInFrame = false;
        if (this.application) this.clearApplication();
        this.acknowledgedClose = ev.retry === true || ev.retry === false;
        if (ev.retry && !this.hiddenClosed) {
          this.scheduleRetry(ev.reason);
        } else {
          // 对方主动断开：不自动重连
          this.invalidateMonitorConnection();
          this.sid = null;
          if (this.micDevice !== null) {
            this.micDevice = null;
            this.micEnabled = false;
          }
          this.stopUsbVideo();
          this.syncAudio();
          this.syncMic();
          this.syncGamepads();
          this.closedReason = ev.reason;
          // 对方换了控制码 / 断开了所有控制端：凭证作废了（断开所有控制端时对方换了密钥），
          // 之后手动重连就是普通的连接请求
          if (ev.reason.kind === "codeChanged" || ev.reason.kind === "kicked") this.resume = null;
          this.state = "closed";
          this.emit();
        }
        this.applyCursor();
        if (ev.retry === false) this.hiddenClosed?.();
        return;
    }
    this.reconcileViewerFit();
    this.emit();
  }

  private sessionChatAllowed(): boolean {
    if (!sessionChatBuildEnabled() || api.kind !== "desktop" || this.disposed) return false;
    if (this.mode !== "desktop" || this.state !== "live" || this.sid === null) return false;
    if (this.chatRevoked()) return false;
    const bound = this.chatBinding;
    return bound != null && bound.sid === this.sid && bound.transport === this.transportEpoch;
  }

  /** The session is read-only, awaiting read-only confirmation, read-only locked, or input-protected, or not in desktop mode. */
  private chatRevoked(): boolean {
    return this.mode !== "desktop" || this.viewOnly || this.viewOnlyPending || this.viewOnlyLocked === true
      || this.inputProtectionWarning;
  }

  private sendSessionChat(frame: string): boolean {
    const sid = this.sid;
    if (sid === null || !this.sessionChatAllowed()) return false;
    this.command({ cmd: "sessionChat", sid, frame });
    return true;
  }

  private async sendConfirmedChat(frame: string): Promise<boolean> {
    const sid = this.sid;
    const transport = this.transportEpoch;
    const binding = this.chatBinding;
    if (sid === null || binding === null || !this.sessionChatAllowed()) return false;
    try {
      await this.link.command({ cmd: "sessionChat", sid, frame });
    } catch {
      return false;
    }
    return this.sid === sid && this.transportEpoch === transport && this.chatBinding === binding
      && this.sessionChatAllowed();
  }

  private clearLiveChat() {
    this.chatBinding = null;
    this.liveChat?.reset();
  }

  /** 对会话的操作（失败了也没关系：会话断了会另外收到 closed） */
  private command(c: Command) {
    if (c.cmd === "virtualDisplay" || c.cmd === "virtualLayout") {
      (this.viewerFit ??= new ViewerFitSession()).request(c);
      this.reconcileViewerFit();
    }
    void this.link.command(c).catch(() => {});
  }

  /** 音画同步当前是否生效（开关打开且正在播放声音） */
  get syncActive(): boolean {
    return this.syncOn;
  }

  private videoRecovered() {
    if (this.notice?.kind === "noCommonCodec") { this.notice = null; this.emit(); }
  }

  /**
   * 本机实际无法解码这种格式（探测时说支持，但一帧也解不出来）：
   * H.264 改用 AVC 格式重试；其它格式从可用列表里去掉，并让被控端按优先级改用下一个能用的格式。
   * 关键帧 Worker 已经要了。
   */
  private onUndecodable(codec: Codec, rivVideo?: Codec) {
    if (this.nativePrepared) return; // 接管前 WebCodecs 的迟到回调
    if (codec === "riv" && rivVideo) {
      // 仅撤回本次 RIV 的视频能力。全部撤回时仍保留无损层。
      if (this.requestedCodec !== "riv" || !this.rivDecoders.includes(rivVideo)) return;
      this.rivDecoders = this.rivDecoders.filter((c) => c !== rivVideo);
      this.refreshCodec();
      return;
    }
    const { webDecoders, nativeDecoders } = store.get();
    const web = webDecoders.filter((c) => c !== codec);
    if (webDecoders.includes(codec)) store.setWebDecoders(web);
    if (this.settings.codec === codec && !nativeDecoders.includes(codec)) {
      const to = bestCodec(web, this.hostCodecs);
      if (!to) {
        this.notice = { kind: "noCommonCodec" };
        this.emit();
        return;
      }
      console.warn(`can't decode ${codec} here, switching to ${to}`);
      this.notice = { kind: "codecFallback", codec: CODEC_LABEL[codec], to: CODEC_LABEL[to] };
      this.updateSettings({ ...this.settings, codec: to }, "fallback");
    } else if (!web.includes(this.settings.codec)) {
      // 用户偏好在原生上仍然可用。仅本次 Canvas 播放临时改格式，不覆盖设备偏好。
      this.refreshCodec();
    }
  }

  /** 光标包（可能是更大的缓冲区中的一段：前面还有 4 字节的 ch） */
  private onCursor(pkt: Uint8Array) {
    if (this.viewOnly) return; // 对方把真实光标画在画面里，不跟随本机指针。
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const c = media.cursorHeader(dv);
    // 负载从头里写的长度处开始（以后的版本可能把头加长）
    const rgba = media.payload(pkt, dv);
    this.cursorVisible = c.visible;
    this.cursorInFrame = c.inFrame;
    const s = c.shape;
    if (s && s.width > 0 && s.height > 0 && rgba.byteLength >= s.width * s.height * 4) {
      // 新的形状：存进被控端指定的槽位。复制一份，不一直占着整个包的缓冲区
      const img: CursorImage = {
        w: s.width,
        h: s.height,
        hx: s.hotX,
        hy: s.hotY,
        rgba: new Uint8ClampedArray(rgba.subarray(0, s.width * s.height * 4)),
      };
      this.cursorSlots.set(c.slot, img);
      this.cursorRaw = img;
    } else if (c.cached) {
      // 槽位里已有的形状（例如动画光标的下一帧）；万一没有（不应该发生）就保持原样
      this.cursorRaw = this.cursorSlots.get(c.slot) ?? this.cursorRaw;
    }
    // 被控端的光标隐藏了：鼠标改发相对移动（会回调 onModeChange 刷新指针）
    for (const input of this.inputs) input.setRemoteCursorHidden(!c.visible);
    this.applyCursor();
  }

  /** 按每个画面（主窗口的、弹出窗口的）的显示比例缩放远端光标。系统和软件光标共用形状、热点、可见性。 */
  private applyCursor() {
    const { softwareCursor, immersive } = store.get();
    const desktop = this.state === "live" && this.mode === "desktop" && !this.annotating
      && this.hostPlatform !== "android" && this.hostPlatform !== "ios";
    // 键盘锁定也能让网页全屏。光标只看各自窗口的全屏状态，不看 document.fullscreenElement。
    const apply = (input: RemoteInput, fullscreen: boolean, scaleOf: () => number) => {
      const software = desktop && input.mode !== "game" && (softwareCursor === "fullscreen" ? fullscreen : softwareCursor);
      input.cursor.set(this.cursorFor(input, scaleOf), software);
    };
    apply(this.input, immersive, () => this.streamScale(this.mainStreams[0] ?? 0));
    for (const d of this.popouts.values()) {
      const i = this.canvasHome.indexOf(d.popout);
      apply(d.input, d.popout.fullscreen, () => this.streamScale(Math.max(0, i)));
    }
  }

  /** 一个画面上的本机指针：`input` 是这个画面上的鼠标，`scaleOf` 量出对方的一个物理像素在这里是几个 CSS 像素 */
  private cursorFor(input: RemoteInput, scaleOf: () => number): Cursor {
    if (this.viewOnly) return "default";
    if (this.extensionState === "on") return "none"; // 电脑的真实指针已经画在画面里
    // 游戏模式：光标在画面里（对方画的），本机指针锁定着不显示；没锁定时显示一个普通的指针，好去点画面、点工具栏
    if (input.mode === "game") return input.relative ? "none" : "default";
    // 发相对移动时本机指针的位置没有意义，不显示；用户按 Esc 解除了锁定、桌面模式下对方隐藏了光标，就显示一个普通的指针
    if (!this.cursorVisible || input.relative) return input.relative ? "none" : "default";
    // 画面里已经有光标了（例如对方正在拖动、缩放窗口）：默认照样显示本机的（跟手）；设置里关掉了就只看画面里的，不会有两个
    if (this.cursorInFrame && !store.get().localCursor) return "none";
    const c = this.cursorRaw;
    if (!c) return "default";
    // 远端物理像素 → 本地 CSS 像素；限制在 Chromium 支持的 128px 以内
    const scale = Math.min(Math.max(scaleOf(), 0.35), 2, 128 / Math.max(c.w, c.h));
    // 这个形状按差不多的比例生成过（动画光标循环回来、几个窗口里差不多大）：直接用，不再生成一次 PNG
    const made = c.made?.find((m) => Math.abs(scale - m.scale) < 0.02);
    if (made) return made;
    const src = new OffscreenCanvas(c.w, c.h);
    src.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(c.rgba), c.w, c.h), 0, 0);
    const w = Math.max(1, Math.round(c.w * scale));
    const h = Math.max(1, Math.round(c.h * scale));
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d")!;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(src, 0, 0, w, h);
    const hx = Math.min(w - 1, Math.round(c.hx * scale));
    const hy = Math.min(h - 1, Math.round(c.hy * scale));
    const shape = { scale, url: out.toDataURL("image/png"), hx, hy };
    c.made = [shape, ...(c.made ?? [])].slice(0, MADE_CURSORS);
    return shape;
  }

  /**
   * 第 i 路画面上，对方的一个物理像素显示成几个 CSS 像素。主窗口里的几路是按同一个比例缩放的（见 screens.ts）：
   * 按主窗口里的第一路算就行
   */
  private streamScale(i: number): number {
    const display = this.displays[this.shown[i]] ?? this.displays[this.currentDisplay];
    const frame = this.frames[i] ?? this.frames[0];
    const srcWidth = display?.width || frame.w;
    const cssWidth = this.canvases[i]?.getBoundingClientRect().width || frame.w;
    return cssWidth / srcWidth;
  }

  attach(host: HTMLElement) {
    this.detach();
    this.hostEl = host;
    host.appendChild(this.screen);
    const root = host.closest<HTMLElement>(".session-view");
    if (root && store.get().softwareCursor) this.input.cursor.attach(root);
    this.scroller.attach(host);
    this.resizeObs = new ResizeObserver(() => { this.layout(); if (this.canFitViewer) this.emit(); });
    this.resizeObs.observe(host);
    this.layout();
  }

  detach() {
    this.stopNative();
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.scroller.detach();
    this.input.cursor.detach();
    if (this.hostEl && this.screen.parentElement === this.hostEl) this.hostEl.removeChild(this.screen);
    this.hostEl = null;
    this.reconcileViewerFit();
  }

  setScaleMode(m: ScaleMode, zoom = 1, persist = true) {
    const temporary = this.viewerFit?.clear();
    if (temporary) ++this.layoutRevision;
    this.setLocalScale(m, zoom, persist, temporary);
  }

  private setLocalScale(m: ScaleMode, zoom: number, persist = false, temporary = false) {
    const nextZoom = m === "native" && Number.isFinite(zoom) ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom)) : 1;
    const changed = this.scaleMode !== m || this.zoom !== nextZoom;
    if (!changed && !temporary) return;
    if (changed) updateScaleView(this, this.hostEl, this.screen, m, nextZoom, this.interactive, () => this.layout(true));
    if (persist && (this.mode === "desktop" || this.viewOnly)) {
      this.onDisplaySettingsChange?.({
        viewStyle: m === "fit" ? null : m === "localFit" ? { mode: m } : { mode: m, percent: nextZoom * 100 },
      });
    }
    this.emit();
  }

  /** 画面增强的设置（store 的 enhance）变了 */
  refreshLayout() {
    this.layout();
  }

  /** 本机光标的显示或绘制方式变了 */
  refreshCursor() {
    this.applyCursor();
  }

  /**
   * 摆好每一路画面。主窗口：只有一路时和以前一样，画面在显示区域里 1:1 或等比缩放；好几路时按对方的显示器在桌面上的位置
   * 拼在一起、整体缩放到显示区域里（screens.ts），每一路在自己那一块里再 1:1 或等比缩放。
   * 放在弹出窗口里的各自在自己的窗口里摆（layoutPopout）。手动切换显示方式时立即更新请求，不等窗口停止缩放。
   */
  private layout(now = false) {
    this.reconcileViewerFit();
    const main = this.layoutMain();
    for (const d of this.popouts.values()) this.layoutPopout(d);
    this.updateNative();
    if (!main && !this.popouts.size) return;
    this.applyCursor();
    this.updateView(now);
  }

  /** 只有 macOS 桌面版注入此能力。总览、弹窗、滚动画面和需要 Worker 处理的功能保留 Canvas。 */
  private updateNative(notify = true) {
    const { nativeDecoders, enhance } = store.get();
    if (!nativeDecoders.length) return;
    this.nativeAvailable = false;
    if (this.disposed || this.nativeFailures > NATIVE_RETRY_MS.length || this.state !== "live" || this.sid === null ||
        this.mainVideo !== "active" || !this.interactive || !this.hostEl || this.application ||
        this.syncOn || this.screenEnabled || this.popouts.size || this.streamCount !== 1 ||
        this.canvasHome[0] || enhance !== "off") return this.stopNative({ notify });
    const r = this.canvases[0].getBoundingClientRect();
    const host = this.hostEl.getBoundingClientRect();
    // 画面大于滚动区时由浏览器裁切。其余情况只在布局变化时把最终的矩形交给 AppKit。
    if (!r.width || !r.height || r.width > host.width + 0.5 || r.height > host.height + 0.5 ||
        !innerWidth || !innerHeight) return this.stopNative({ notify });
    this.nativeAvailable = true;
    if (!nativeDecoders.includes(this.settings.codec)) return this.stopNative({ notify });
    if (this.nativeRetry !== undefined) return;
    const next = { x: r.left / innerWidth, y: r.top / innerHeight, w: r.width / innerWidth, h: r.height / innerHeight };
    const prev = this.nativeRect;
    // 全屏或等比缩放时相对位置可能完全相同，但 AppKit 仍要重新量一次设备像素。
    const viewport = `${innerWidth}x${innerHeight}@${devicePixelRatio}`;
    if (prev && viewport === this.nativeViewport &&
        prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h) return;
    if (!prev) {
      ++this.nativeGeneration;
      this.nativeQualityReports = this.qualityReports;
      this.watchNative();
    }
    this.nativeRect = next;
    this.nativeViewport = viewport;
    this.view.setNativeVideo(this.nativeGeneration, next);
  }

  /** 由主线程独立观察：首帧超时，或显示线程连定期统计也发不出来。静止画面仍有统计。 */
  private watchNative() {
    clearTimeout(this.nativeTimeout);
    const generation = this.nativeGeneration;
    this.nativeTimeout = setTimeout(() => this.nativeStatus(generation, { state: "failed" }), 3000);
  }

  private stopNative({ restoreCodec = true, notify = true } = {}) {
    const reports = this.qualityReports;
    const codec = reports?.requestedCodec;
    const cleared = reports && reports === this.nativeQualityReports && reports.presentedFps !== null;
    clearTimeout(this.nativeRetry);
    this.nativeRetry = undefined;
    if (this.nativeQualityReports) this.nativeQualityReports.presentedFps = null;
    this.nativeQualityReports = null;
    if (!this.nativeRect) return;
    const wasPrepared = this.nativePrepared;
    this.nativePrepared = false;
    this.nativeReadyAt = undefined;
    this.nativeRect = null;
    this.metalFps = null;
    clearTimeout(this.nativeTimeout);
    this.nativeTimeout = undefined;
    this.canvases[0].classList.remove("metal-ready");
    // 先切换编码，再让 Worker 接手并请求关键帧。旧编码的在途包仍需确认，但不能送进 WebCodecs。
    if (wasPrepared && restoreCodec && !this.disposed) this.refreshCodec();
    this.view.setNativeVideo(this.nativeGeneration, null, store.get().webDecoders);
    if (notify && !this.disposed && (cleared || codec !== reports?.requestedCodec)) this.emit();
  }

  private nativeStatus(generation: number, status: NativeVideoStatus) {
    if (this.disposed || !this.nativeRect || generation !== this.nativeGeneration) return;
    if (status.state === "prepared") {
      if (this.nativePrepared) return;
      const codec = this.qualityReports?.requestedCodec;
      this.nativePrepared = true;
      this.refreshCodec();
      if (codec !== this.qualityReports?.requestedCodec) this.emit();
      return;
    }
    if (status.state === "stats") {
      this.metalFps = status.presentedFps;
      this.decodeMs = status.decodeMs;
      if (this.nativeReadyAt !== undefined) {
        this.watchNative();
        if (status.presentedFps > 0 && performance.now() - this.nativeReadyAt >= NATIVE_STABLE_MS) {
          this.nativeFailures = 0;
        }
      }
      const reports = this.qualityReports;
      if (this.nativePrepared && this.videoMode === "active" && reports &&
          this.nativeQualityReports === reports &&
          (this.rateBoundary === undefined || this.rateBoundary?.acceptPresentation(status.fpsIntervalStartUs))) {
        const changed = reports.presentedFps !== status.presentedFps;
        reports.presentedFps = status.presentedFps;
        this.publishPresentation();
        if (changed) this.emit();
      }
      return;
    }
    if (status.state === "failed") {
      this.stopNative();
      // The fallback keyframe can reach the canvas before the size revision is armed.
      this.view.requestFrameSize(0, true);
      const delay = NATIVE_RETRY_MS[this.nativeFailures++];
      if (delay === undefined) {
        this.nativeAvailable = false;
        return;
      }
      const timer = setTimeout(() => {
        if (this.nativeRetry !== timer || this.nativeGeneration !== generation) return;
        this.nativeRetry = undefined;
        this.updateNative(); // 重新检查前台、模式和窗口尺寸；新一代从关键帧开始
      }, delay);
      this.nativeRetry = timer;
      return;
    }
    if (status.state !== "ready" || ![status.width, status.height].every((v) => Number.isSafeInteger(v) && v > 0)) return;
    this.nativeReadyAt ??= performance.now();
    this.watchNative();
    this.frames[0] = { w: status.width, h: status.height };
    this.viewerFrame = true;
    this.canvases[0].classList.add("metal-ready");
    this.videoRecovered();
    this.layout();
    if (this.canFitViewer) this.emit();
  }

  /** 摆好主窗口里的那几路画面。画面不在页面上（例如切到了别的标签）时什么也不做，返回 false */
  private layoutMain(): boolean {
    const host = this.hostEl;
    if (!host) return false;
    const dpr = devicePixelRatio || 1;
    const r = host.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) this.viewport = { w: Math.floor(r.width * dpr), h: Math.floor(r.height * dpr) };
    // 两种适应窗口的布局相同；固定倍率不受窗口大小限制。
    const area = this.nativeScale ? null : this.viewport;
    const zoom = this.nativeScale ? this.zoom : 1;
    // 在主窗口里的是第几路；每一路占的那一块（设备像素，相对整个画面的左上角）、整个画面的大小，以及要不要对齐到设备像素
    const main = this.mainStreams;
    let tiles: Rect[] = [];
    let box = { w: 0, h: 0 };
    // 好几路时每一块都在整数设备像素上：整个画面对齐了，1:1 显示的那几路就不会发虚
    let snap = true;
    if (main.length === 1) {
      const m = main[0];
      const { w: fw, h: fh } = this.frameSize(m);
      const size = area ? fitSize(fw, fh, area.w, area.h) : { w: Math.round(fw * zoom), h: Math.round(fh * zoom) };
      tiles = [{ x: 0, y: 0, w: size.w, h: size.h }];
      box = size;
      // 固定缩小按解码尺寸乘倍率，不能再按窗口拟合。放大倍率仍由浏览器处理，避免生成超大纹理。
      const target: Area | null = zoom < 1 ? { w: size.w, h: size.h, fixed: true } : area;
      snap = this.sendLayout(m, target, size);
    } else if (main.length > 1) {
      const placed = layoutTiles(placeDisplays(main.map((i) => this.displays[this.shown[i]])), area, zoom);
      tiles = placed.tiles;
      box = placed;
    }
    const ss = this.screen.style;
    ss.width = `${box.w / dpr}px`;
    ss.height = `${box.h / dpr}px`;
    this.canvases.forEach((c, i) => {
      // 在弹出窗口里：在那边摆
      if (this.canvasHome[i]) return;
      const st = c.style;
      const k = main.indexOf(i);
      const tile = tiles[k];
      if (k < 0 || !tile) {
        st.display = "none";
        return;
      }
      st.display = "";
      let size = { w: tile.w, h: tile.h };
      if (main.length > 1) {
        // 这一路的画面还没到：先按它的显示器的宽高比
        const { w: fw, h: fh } = this.frameSize(i);
        size = fitSize(fw, fh, tile.w, tile.h);
        this.sendLayout(i, area || zoom < 1 ? { w: tile.w, h: tile.h } : null, size);
      }
      st.left = `${(tile.x + Math.floor((tile.w - size.w) / 2)) / dpr}px`;
      st.top = `${(tile.y + Math.floor((tile.h - size.h) / 2)) / dpr}px`;
      st.width = `${size.w / dpr}px`;
      st.height = `${size.h / dpr}px`;
    });
    ss.left = ss.top = "";
    if (snap && (!this.nativeScale || zoom < 1)) {
      // 画布已经是显示大小时左上角要落在整数设备像素上，否则浏览器还会再插值。
      const c = this.screen.getBoundingClientRect();
      const align = (v: number) => (Math.round(v * dpr) - v * dpr) / dpr;
      ss.left = `${align(c.left)}px`;
      ss.top = `${align(c.top)}px`;
    }
    return true;
  }

  /**
   * 摆好一个弹出窗口里的画面：和主窗口只有一路时一样，在窗口里 1:1 或等比缩放（弹出窗口总是按窗口大小显示）。
   * 窗口可能在另一个显示器上，设备像素比例按它的算
   */
  private layoutPopout(d: Detached) {
    const p = d.popout;
    const i = this.canvasHome.indexOf(p);
    const c = this.canvases[i];
    const area = p.viewport;
    if (!c || !area) return;
    const dpr = p.dpr;
    // 应用的外框本身跟随画面尺寸。让 CSS 铺满，不做桌面 fitSize 的二次缩放和留边。
    if (d.app) {
      this.sendLayout(i, { ...area, fixed: true }, area);
      return;
    }
    const display = this.displays.find((x) => x.name === d.name);
    const { w: fw, h: fh } = this.frames[i] ?? (display ? { w: display.width, h: display.height } : this.frameSize(i));
    const size = fitSize(fw, fh, area.w, area.h);
    const snap = this.sendLayout(i, area, size);
    const ss = p.screen.style;
    ss.width = `${size.w / dpr}px`;
    ss.height = `${size.h / dpr}px`;
    const st = c.style;
    st.display = "";
    st.left = st.top = "0px";
    st.width = ss.width;
    st.height = ss.height;
    ss.left = ss.top = "";
    if (snap) {
      const r = p.screen.getBoundingClientRect();
      const align = (v: number) => (Math.round(v * dpr) - v * dpr) / dpr;
      ss.left = `${align(r.left)}px`;
      ss.top = `${align(r.top)}px`;
    }
  }

  /** 第 i 路画面的大小（像素）：画面还没到时按它的显示器（还不知道是哪个时是 16:9） */
  private frameSize(i: number): { w: number; h: number } {
    const f = this.frames[i];
    if (f) return f;
    const d = this.displays[this.shown[i]];
    return d ? { w: d.width, h: d.height } : { w: 16, h: 9 };
  }

  /** area 是传给 Worker 的可用区域，size 是实际显示大小。返回画布是否与显示像素一一对应。 */
  private sendLayout(stream: number, area: Area | null, size: Area) {
    const { w, h } = this.frameSize(stream);
    // 总览缩略图不处理；独立窗口即使主窗口在后台也按自己的尺寸绘制。
    const active = this.interactive || !!this.canvasHome[stream];
    const enhance = active ? store.get().enhance : "off";
    const plan = renderPlan(w, h, active ? area : null, enhance);
    const shown = plan.enhance ? area : null;
    const key = shown ? `${shown.w}x${shown.h}/${shown.fixed ? "fixed" : "fit"}/${enhance}` : `-/${enhance}`;
    if (key !== this.sentLayouts[stream]) {
      this.sentLayouts[stream] = key;
      this.view.setLayout(stream, shown, enhance);
    }
    // 125% 等分数 DPI 下 CSS 布局取整仍可能让合成器再插值一次。只有绘制和显示尺寸
    // 一致才关闭插值；固定放大等路径要恢复平滑缩放，即使没有新布局要发给 Worker。
    const exact = active && plan.w === size.w && plan.h === size.h;
    this.canvases[stream].style.imageRendering = exact ? "pixelated" : "";
    return exact;
  }

  /** 固定倍率显示（包括 1:1，超出窗口时可滚动） */
  private get nativeScale() {
    return this.scaleMode === "native" && this.interactive;
  }

  /** 现在显示几路画面：对方说的（显示器的序号都对得上、都有 canvas 时），至少一路 */
  private get streamCount(): number {
    const n = this.shown.length;
    const ok = n <= this.canvases.length && this.shown.every((i) => i < this.displays.length);
    return n > 1 && ok ? n : 1;
  }

  /** 对方说了现在的显示器列表和每一路画面是哪个显示器（对方没说的时候只有第 0 路） */
  private setShown(displays: DisplayInfo[], current: number, shown: number[] | undefined, newConnection = false) {
    const next = shown?.length ? shown : [current];
    const selectionChanged = this.currentDisplay !== current || this.shown.length !== next.length ||
      next.some((index, i) => this.shown[i] !== index || this.displays[this.shown[i]] !== displays[index]);
    if (newConnection || selectionChanged) this.rotateSurfaceEpoch();
    if (this.currentDisplay !== current || this.shown.length !== next.length || next.some((index, i) =>
      this.shown[i] !== index || this.displays[index]?.name !== displays[index]?.name ||
      this.displays[index]?.index !== displays[index]?.index)) {
      this.invalidateFrameRates(!newConnection);
      if (this.qualityReports) this.qualityReports.encoderCodec = null;
    }
    if (this.state === "live") this.displayConnection = this.monitorConnection;
    const before = this.displays[this.shown[0]], after = displays[shown?.[0] ?? current];
    // A reconnect can retain the same display while the worker resets its decoder.
    if (newConnection || before?.name !== after?.name || before?.index !== after?.index) {
      this.viewerFrame = false;
      if (after) {
        // A returning display can reuse the previous frame size and native rect.
        if (this.nativeRect) this.stopNative({ notify: false });
        this.view.requestFrameSize(0, true);
      }
    }
    this.displays = displays;
    this.currentDisplay = current;
    this.shown = next;
    // 第一次：只看一个显示器时就看对方开始时给的那个（主显示器）
    if (this.wantName === null) this.wantName = displays[current]?.name ?? null;
    if (displays.length && this.initialWebLayoutPending) {
      this.initialWebLayoutPending = false;
      const savedSelection = this.monitorLayout?.selected;
      if (savedSelection !== undefined && !displays.some((d) => d.name === savedSelection)) {
        this.monitorLayoutWarning = true;
      }
    }
    if (this.canStoreMonitorLayout) {
      for (const [name, { popout }] of this.popouts) {
        if (popout?.closed || popout?.win?.closed) this.dropPopout(name);
      }
      for (const [name, popout] of this.opening) {
        if (!popout.closed && !popout.win?.closed) continue;
        popout.close();
        if (this.opening.get(name) === popout) popout.onClosed?.();
        if (this.opening.get(name) === popout) this.opening.delete(name);
      }
      const available = new Set(displays.map((d) => d.name));
      const limit = Math.max(0, Math.min(this.maxStreams, MAX_STREAMS) - 1);
      let kept = 0;
      for (const name of new Set([...this.popouts.keys(), ...this.opening.keys()])) {
        if (kept < limit && (!displays.length || available.has(name))) {
          kept++;
          continue;
        }
        this.monitorLayoutWarning = true;
        this.closeOpeningMonitor(name);
        this.dropPopout(name);
      }
    } else {
      for (const name of [...this.popouts.keys()]) {
        if (this.maxStreams < 2 || (displays.length > 0 && !displays.some((d) => d.name === name))) this.dropPopout(name);
      }
    }
    if (displays.length && !this.extension) {
      const detached = new Set([...this.popouts.keys(), ...this.opening.keys()]);
      // Keep an explicit selection, but reserve pending windows when choosing a replacement.
      if (!this.allDisplays && this.interruptedOpenings.size
        && displays.some((d) => !detached.has(d.name) && !this.interruptedOpenings.has(d.name))) {
        for (const name of this.interruptedOpenings) detached.add(name);
      }
      const { selected, allDetached } = resolveMonitorSelection(this.wantName, displays, detached);
      this.wantName = selected;
      if (allDetached && selected !== null) {
        this.monitorLayoutWarning = true;
        this.closeOpeningMonitor(selected);
        this.dropPopout(selected);
      }
    }
    this.placeCanvases(this.shown);
    this.restorePendingMonitorWindows();
  }

  /** 一路画面的新 canvas，放进 `home`（null = 主窗口）的画面里，还没交给 Worker */
  private newCanvas(home: Popout | null): HTMLCanvasElement {
    const c = (home?.doc ?? document).createElement("canvas");
    c.className = "remote-canvas";
    c.width = 16;
    c.height = 9;
    (home?.screen ?? this.screen).appendChild(c);
    return c;
  }

  /** Transfer a fresh canvas when a stream moves to another window. */
  private placeCanvases(displays: number[], replace = false) {
    if (this.application && this.appFirstSeq === undefined) return;
    const n = Math.min(displays.length, MAX_STREAMS);
    // The host may still report only detached streams while the new main stream is pending.
    if (!this.application && n > 0 && displays.slice(0, n).every((d) => this.homeOf(d))
      && this.wanted().every((d) => this.homeOf(d))) {
      this.dropPopout(this.displays[displays[0]].name);
    }
    for (let i = 0; i < n; i++) {
      const home = this.homeOf(displays[i]);
      if (!replace && this.canvases[i] && this.canvasHome[i] === home) continue;
      if (this.application) this.appReady = false;
      // A replacement primary canvas is a new capture surface: retire the old
      // epoch and approval so the provider waits for a fresh host grant.
      if (i === 0) this.rotateSurfaceEpoch();
      this.canvases[i]?.remove();
      const c = this.newCanvas(home);
      this.canvases[i] = c;
      this.canvasHome[i] = home;
      // Worker 里是新的解码器：怎么显示要重新告诉它
      this.sentLayouts[i] = "";
      this.view.addCanvas(i, c, this.appFirstSeq);
      // Invalidate queued size messages from the old decoder even when firstSeq repeats.
      if (this.application) {
        this.view.requestFrameSize(0);
        this.renewAppInput?.();
      }
    }
  }

  /** 第 display 个显示器在哪个窗口里：弹出去了的是它的弹出窗口，否则是主窗口（null） */
  private homeOf(display: number): Popout | null {
    const name = this.displays[display]?.name;
    return (name !== undefined && this.popouts.get(name)?.popout) || null;
  }

  /** 在主窗口里显示的是第几路（别的在弹出窗口里） */
  private get mainStreams(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.streamCount; i++) if (!this.canvasHome[i]) out.push(i);
    return out;
  }

  /** 指针（屏幕坐标）在主窗口里的第几路画面上的哪里：落在缝里、外面时是最近的那一路的边上 */
  private locate(x: number, y: number): ReturnType<Locate> {
    const main = this.mainStreams;
    const hit = hitTest(main.map((i) => this.canvases[i].getBoundingClientRect()), x, y);
    return hit ? { x: hit.x, y: hit.y, stream: main[hit.index] } : null;
  }

  /** 指针（弹出窗口里的坐标）在那个窗口的画面上的哪里 */
  private locatePopout(popout: Popout, x: number, y: number): ReturnType<Locate> {
    const i = this.canvasHome.indexOf(popout);
    const c = this.canvases[i];
    const hit = c ? hitTest([c.getBoundingClientRect()], x, y) : null;
    return hit ? { x: hit.x, y: hit.y, stream: i } : null;
  }

  /**
   * 想看的显示器（第 i 项是第 i 路）：只看一个时是选的那个，再加上弹出去的；都看时它在第 0 路（切换时这一路不用重建），
   * 接着是别的。对方的路数不够时先保证选的那个和弹出去的
   */
  private wanted(): number[] {
    return wantedDisplays(this.displays, this.wantName, this.monitorLayout !== null, this.currentDisplay,
      Math.min(this.maxStreams, MAX_STREAMS), this.popouts, this.allDisplays);
  }

  /** Calculate each stream size from its viewport. */
  private wantedView(): StreamView[] {
    const viewport = this.interactive && this.scaleMode !== "fit" ? null : this.viewport;
    return wantedStreamView(this.wanted(), this.displays, viewport, (display) => this.homeOf(display));
  }

  /** Debounce viewport size changes and send stream changes immediately. */
  private updateView(now = false) {
    if (this.sid === null || this.disposed || this.extension) return;
    if (this.application && this.appFirstSeq === undefined) return;
    const want = this.wantedView();
    if (!want.length) return;
    clearTimeout(this.viewTimer);
    this.viewTimer = undefined;
    const sent = this.sentView;
    if (sent && sameView(sent, want)) return;
    const owner = this.applicationOwner();
    const canvas = this.canvases[0];
    const apply = () => {
      if (owner && (!owner() || canvas !== this.canvases[0])) return;
      this.viewTimer = undefined;
      if (this.sid === null) return;
      // 对方开始发这几路之前，Worker 里就要有画它们的 canvas（放在各自的窗口里）
      this.placeCanvases(want.map((v) => v.display));
      this.sentView = want;
      this.command({ cmd: "view", sid: this.sid, streams: want });
    };
    const moved = !sent || sent.length !== want.length || sent.some((s, i) => s.display !== want[i].display);
    const t = performance.now();
    const quiet = t - this.viewAt >= VIEW_LIMIT_DELAY_MS;
    this.viewAt = t;
    if (now || moved || quiet) apply();
    else this.viewTimer = window.setTimeout(apply, VIEW_LIMIT_DELAY_MS);
  }

  /** 标签在控制台中可见（包括总览）和控制台本身可见是两件事。 */
  setVisible(inView: boolean, consoleHidden = false) {
    const mode = consoleHidden ? "paused" : inView ? "active" : "background";
    if (mode === this.mainVideo) return;
    this.mainVideo = mode;
    this.updateNative(false); // syncVideo publishes the final mode and fallback together
    this.syncVideo();
  }

  /** 每个会话单独判断：有任一弹窗可见就保持原画质。单窗口会话弹出后，主窗口里没有画面。 */
  private syncVideo(notify = true) {
    if (this.disposed) return;
    let mode: VideoMode = this.application && this.popouts.size ? "paused" : this.mainVideo;
    for (const { popout } of this.popouts.values()) {
      if (!popout.hidden) {
        mode = "active";
        break;
      }
    }
    // OBS 还在使用画面时，最小化控制台不能让它停在最后一帧。
    if (this.screenEnabled) mode = "active";
    const previous = this.videoMode;
    if (mode === previous) return;
    this.videoMode = mode;
    this.invalidateFrameRates();
    if (this.sid !== null) {
      this.pushSettings();
      if (mode === "active" || previous === "paused") this.view.requestKeyframe();
    }
    if (notify) this.emit();
  }

  /** 是否为当前正在查看的会话（只有它播放声音、只有它收本机的麦克风） */
  setForeground(v: boolean) {
    if (this.foreground === v) return;
    this.foreground = v;
    this.reconcileViewerFit();
    let selectedCleared = false;
    if (!v) {
      if (this.micDevice !== null) {
        this.micDevice = null;
        this.micEnabled = false;
        selectedCleared = true;
      }
      if (this.cameraDevice !== null) selectedCleared = true;
      this.stopUsbVideo();
    } else this.restorePendingMonitorWindows();
    if (this.virtualDisplayChoice?.follow) this.syncVirtualDisplay();
    this.syncAudio();
    this.syncMic();
    this.syncGamepads();
    if (selectedCleared) this.emit();
  }

  /** 把本机的手柄插到对方电脑上（开关）。关掉时对方拔掉它们，打开时重新发一遍手柄现在的样子 */
  setGamepadEnabled(v: boolean) {
    if (this.viewOnly || this.gamepadEnabled === v) return;
    this.gamepadEnabled = v;
    if (!v && this.gamepadState !== null) {
      this.enqueue(Array.from({ length: MAX_PADS }, (_, pad) => ({ type: "gamepadRemoved", pad }) as const), true);
    }
    if (v && this.gamepadClaimed) gamepads.resync(this);
    this.emit();
  }

  /** Local gamepad may be sent: enabled, supported by the peer (unsupported devices wait for use), and host-approved. */
  get gamepadSendable(): boolean {
    return this.gamepadEnabled && this.peripheralApproved("input.gamepad") &&
      (this.gamepadState === "ready" || this.gamepadState === "failed");
  }

  /**
   * 手柄：正在查看、画面可以操作、连着、对方说了它能不能接时，本机的手柄交给这个会话（接不了的也要：按下按钮时说一声为什么）。
   * 不再交给它时，GamepadHub 先让对方把按着的手柄放回原位
   */
  private syncGamepads() {
    const want = !this.viewOnly && !this.annotating && this.foreground && this.interactive && this.sid !== null && !this.disposed && this.gamepadState !== null && this.peripheralApproved("input.gamepad");
    if (want === this.gamepadClaimed) return;
    const wasClaimed = this.gamepadClaimed;
    this.gamepadClaimed = want;
    if (want) {
      gamepads.claim(this);
      return;
    }
    this.releasingGamepad = true;
    this.gamepadReleaseSent = false;
    try {
      gamepads.release(this);
    } finally {
      this.releasingGamepad = false;
    }
    // Explicit release always clears host occupancy, even when the hub had
    // no pressed pads (and therefore sent no rest events) or approval was lost.
    if (wasClaimed && !this.gamepadReleaseSent && this.sid !== null && !this.disposed && !this.viewOnly) {
      this.enqueue([{ type: "releaseAll" }], true);
    }
  }

  /** 本机手柄的输入（GamepadHub 只在这个会话是正在操作的那个时交过来） */
  gamepadInput(events: InputEvent[], urgent: boolean) {
    if (this.gamepadSendable) {
      this.enqueue(events, urgent);
      return;
    }
    // Release/rest events must reach the host independently of the approval
    // gate so released gamepads cannot stay claimed InUse on the host. Only
    // treat rest-only input as a release after the claim was cleared (or when
    // ReleaseAll is explicit); normal rest polls while still claimed stay
    // gated by approval.
    if (gamepadReleaseEvents(events) &&
        (!this.gamepadClaimed || events.some((event) => event.type === "releaseAll")) &&
        this.sid !== null && !this.disposed && !this.viewOnly) {
      const release: InputEvent[] = events.some((event) => event.type === "releaseAll")
        ? events
        : [...events, { type: "releaseAll" }];
      this.enqueue(release, urgent);
      if (this.releasingGamepad) this.gamepadReleaseSent = true;
      return;
    }
    // 对方接不了：第一次按下按钮时说一声为什么（不盖住别的提示）
    const pressed = events.some((e) => e.type === "gamepad" && (e.buttons ?? 0) !== 0);
    if (pressed && this.gamepadEnabled && this.gamepadState !== null &&
        this.gamepadState !== "ready" && this.gamepadState !== "failed" && !this.gamepadTold) {
      this.gamepadTold = true;
      if (!this.notice) {
        this.notice = { kind: "gamepadUnavailable", state: this.gamepadState, platform: this.hostPlatform, detail: this.gamepadDetail };
        this.emit();
      }
    }
  }

  get micDeviceId(): string | null {
    return this.micDevice;
  }
  get cameraDeviceId(): string | null {
    return this.cameraDevice;
  }

  /** Select a specific microphone; null returns to the original default selection. Cannot switch while capture is active (including pending/open) */
  setMicDeviceId(value: string | null) {
    if (value !== null && (typeof value !== "string" || value.length === 0)) return;
    if (this.micDevice === value) return;
    if (this.micEnabled || this.micCapturing) return;
    if (value !== null && !this.selectedCaptureAllowed()) return;
    this.micDevice = value;
    this.emit();
  }

  /** Select a specific camera; null reverts to original default selection. Cannot change while capture is in progress (including pending/open) */
  setCameraDeviceId(value: string | null) {
    if (value !== null && (typeof value !== "string" || value.length === 0)) return;
    if (this.cameraDevice === value) return;
    if (this.cameraEnabled || this.cameraActive) return;
    if (value !== null && !this.selectedCaptureAllowed()) return;
    this.cameraDevice = value;
    this.emit();
  }

  setMicEnabled(v: boolean) {
    if (this.viewOnly || (v && this.inputProtectionWarning)) return;
    if (v && this.micDevice !== null &&
      (!this.selectedCaptureAllowed() || this.micState === null || this.micState === "unsupported")) return;
    this.micEnabled = v;
    if (v) this.micError = null;
    else this.micDevice = null;
    this.syncMic();
    this.emit();
  }

  setCameraEnabled(on: boolean) {
    if (on === this.cameraEnabled) return;
    if (on && (this.disposed || !this.foreground || this.state !== "live" || this.sid === null ||
      this.mode !== "desktop" || !this.cameraState || this.cameraState === "unsupported")) return;
    if (on && this.cameraDevice !== null && !this.selectedCaptureAllowed()) return;
    this.cameraEnabled = on;
    if (on) {
      this.cameraGeneration = (this.cameraGeneration + 1) >>> 0 || 1;
      this.cameraError = null;
      this.cameraState = "available";
    } else {
      this.cameraDevice = null;
      this.stopCamera();
      if (this.cameraState === "ready" || this.cameraState === "streaming") this.cameraState = "available";
    }
    if (this.sid !== null) {
      this.command({ cmd: "camera", sid: this.sid, generation: on ? this.cameraGeneration : 0 });
    }
    this.emit();
  }

  setScreenEnabled(on: boolean) {
    if (on === this.screenEnabled) return;
    if (on && (api.kind !== "desktop" || !this.foreground || this.disposed || this.application ||
      this.state !== "live" || this.sid === null)) return;
    this.screenEnabled = on;
    this.updateNative(false);
    this.screenState = null;
    if (on) this.screenGeneration = (this.screenGeneration + 1) >>> 0 || 1;
    this.view.setScreenOutput(on ? this.screenGeneration : 0);
    this.syncVideo(false);
    this.emit();
  }

  private onScreenStatus(generation: number, state: CameraState) {
    if (!this.screenEnabled || generation !== this.screenGeneration) return;
    if (state !== "ready" && state !== "streaming") this.setScreenEnabled(false);
    this.screenState = state;
    this.emit();
  }

  private stopUsbVideo() {
    this.cameraDevice = null;
    if (this.cameraEnabled) this.setCameraEnabled(false);
    else if (this.cameraActive) {
      this.cameraActive = false;
      this.camera?.stop();
    }
    if (this.screenEnabled) this.setScreenEnabled(false);
  }

  private viewerFit?: ViewerFitSession;
  private viewerFrame = false;
  private viewerContext(): ViewerFitContext | null {
    const status = this.virtualDisplay;
    const layout = this.virtualLayout;
    const target = this.displays?.[this.shown?.[0]];
    if (this.sid == null || this.mode !== "desktop" || this.extension || this.hostPlatform !== "windows" || this.mainVideo !== "active"
      || !this.foreground || !this.interactive || this.annotating || this.viewOnlyLocked || this.viewOnlyPending
      || !this.virtualDisplayEditable || !toolbarModuleEnabled("display.virtual") || status?.state !== "ready"
      || this.restoreDisplayPending || this.restoreLayoutPending || this.layoutRestorePending || this.initialWebLayoutPending
      || this.virtualDisplayChoice?.follow || status.settings.follow || this.viewerFit?.pending
      || this.virtualLayoutConflict || (layout && layout.state !== "prepared" && layout.state !== "ready")
      || this.allDisplays || this.shown.length !== 1 || this.popouts.size || this.opening.size
      || !target?.name || this.displays[this.wanted()[0]] !== target || this.canvasHome[0]
      || ![status.width, status.height].every((v) => Number.isSafeInteger(v) && v > 0) || !Number.isFinite(status.scale) || status.scale <= 0) return null;
    const area = measureViewer(this.hostEl, this.viewerFrame ? this.frames[0] : undefined);
    return area && { ...area, sid: this.sid, connection: this.monitorConnection, revision: this.viewerFit?.revision ?? 0,
      display: JSON.stringify([target.name, target.index, target.x, target.y, target.width, target.height, status.settings.width, status.settings.height, status.settings.scale]),
      sourceWidth: status.width, sourceHeight: status.height, scale: status.scale, mode: this.scaleMode, zoom: this.zoom };
  }
  get canFitViewer() { return (this.scaleMode !== "localFit" || !!this.viewerFitTicket) && this.viewerContext() !== null; }
  get viewerFitSize() { return ViewerFitSession.size(measureViewer(this.hostEl, this.viewerFrame ? this.frames[0] : undefined), this.nativeScale ? this.zoom : null); }
  get viewerFitState(): ViewerFitState { return this.viewerFit?.state ?? "idle"; }
  get viewerFitTicket(): ViewerFitPlan | null { return this.viewerFit?.ticket ?? null; }
  viewerFitPlan(): ViewerFitPlan | null { return (this.viewerFit ??= new ViewerFitSession()).plan(this.viewerContext()); }
  cancelViewerFit(plan: ViewerFitPlan) { this.viewerFit?.cancel(plan); }
  applyViewerFit(plan: ViewerFitPlan): boolean {
    if (!this.viewerFit?.apply(plan, this.viewerContext())) return false;
    ++this.layoutRevision;
    this.setLocalScale("localFit", 1);
    return this.viewerFit.ticket === plan && this.scaleMode === "localFit" && this.zoom === 1;
  }
  undoViewerFit(ticket: ViewerFitPlan): boolean {
    const restore = this.viewerFit?.undo(ticket, this.viewerContext());
    if (!restore) { this.reconcileViewerFit(); return false; }
    this.setLocalScale(restore.mode, restore.zoom);
    return this.scaleMode === restore.mode && this.zoom === restore.zoom;
  }
  private reconcileViewerFit(reset = false) {
    const restore = this.viewerFit?.reconcile(reset ? null : this.viewerContext(), reset, this.scaleMode, this.zoom);
    if (!restore) return;
    updateScaleView(this, this.hostEl, this.screen, restore.mode, restore.zoom, this.interactive, () => this.layoutMain());
    // Measure after scroll restoration without re-entering emit() on Canvas fallback.
    if (!reset && this.view && !this.disposed) this.updateNative(false);
  }

  private get virtualDisplayEditable() {
    const status = this.virtualDisplay;
    return !!status && !this.layoutRequested && !this.virtualLayout?.monitors.length
      && this.virtualLayout?.state !== "shared"
      && status.state !== "shared" && status.state !== "applying"
      && !this.disposed && this.state === "live" && !this.viewOnly && !this.application;
  }

  private resetVirtualDisplays(resetConnection = true) {
    this.reconcileViewerFit(resetConnection);
    if (resetConnection) this.virtualLayoutConflict = false;
    this.virtualLayout = null;
    this.layoutRequested = false;
    this.restoreLayoutPending = !!this.virtualLayoutChoice?.length;
    this.restoreDisplayPending = !!this.virtualDisplayChoice;
    this.syncVirtualDisplay(null);
  }

  private get layoutEditable() {
    const status = this.virtualLayout;
    return this.mode === "desktop" && !this.disposed && this.state === "live"
      && !!status && status.state !== "shared" && status.state !== "applying";
  }

  configureVirtualLayout(monitors: VirtualMonitor[]) {
    if (this.sid === null || !this.layoutEditable || !validVirtualLayout(monitors)) return;
    this.virtualLayoutConflict = false;
    this.restoreLayoutPending = false;
    this.virtualLayoutChoice = monitors;
    this.restoreDisplayPending = !monitors.length && !!this.virtualDisplayChoice;
    this.layoutRequested = true;
    this.syncVirtualDisplay();
    this.command({ cmd: "virtualLayout", sid: this.sid, monitors });
    this.onDisplaySettingsChange?.({ virtualLayout: monitors });
  }

  /** 只有用户点“应用”才记住。跟随本机时下次重新读屏幕，不直接重放上次的宽高。 */
  configureVirtualDisplay(settings: VirtualDisplaySettings) {
    if (this.sid === null || !this.virtualDisplayEditable
      || (this.extension && (settings.width !== 0 || settings.height !== 0))) return;
    this.command({ cmd: "virtualDisplay", sid: this.sid, settings });
    if (this.extension) return;
    this.restoreDisplayPending = false;
    this.virtualDisplayChoice = settings.width === 0 && settings.scale === 0 ? null : settings;
    this.syncVirtualDisplay();
    this.onDisplaySettingsChange?.({ virtualDisplay: this.virtualDisplayChoice });
  }

  private get canSyncVirtualLayout() {
    const layout = this.virtualLayout;
    return !this.virtualLayoutConflict && (layout == null || layout.state === "prepared" || layout.state === "ready");
  }

  /** Hello、sid 和虚拟屏能力可能按不同顺序到达。只在独占且可编辑时恢复，之后不追着 Windows 的读数重发。 */
  private syncVirtualDisplay(status = this.virtualDisplay) {
    const followRevision = (this.displayFollowRevision ?? 0) + 1;
    this.displayFollowRevision = followRevision;
    this.stopDisplayFollow?.();
    this.stopDisplayFollow = undefined;
    this.virtualDisplay = status;
    if (!this.canSyncVirtualLayout) return;
    const choice = this.virtualDisplayChoice;
    const sid = this.sid;
    // 新被控端先报告布局能力。恢复时只比较请求，不因读回值、共享状态变化或 DPI 失败反复重建。
    if (sid !== null && this.restoreLayoutPending && this.layoutEditable && this.virtualLayout) {
      const monitors = this.virtualLayoutChoice;
      this.restoreLayoutPending = false;
      if (!sameLayoutSettings(monitors, this.virtualLayout.monitors)) {
        this.layoutRequested = true;
        this.command({ cmd: "virtualLayout", sid, monitors });
      }
    }
    if (!choice || !status || sid === null || this.mode !== "desktop" || !this.virtualDisplayEditable) return;
    let last = status.settings;
    const apply = (settings: VirtualDisplaySettings) => {
      this.restoreDisplayPending = false;
      if (sameDisplaySettings(last, settings)) return;
      last = settings;
      this.command({ cmd: "virtualDisplay", sid, settings });
    };
    if (!choice.follow) {
      if (this.restoreDisplayPending) apply(choice);
      return;
    }
    // 跟随只在当前标签生效。首次恢复后，等被控端确认了用户的选择才随屏幕变化。
    if (!this.foreground || (!this.restoreDisplayPending && (!last.follow || last.scale !== choice.scale))) return;
    this.stopDisplayFollow = watchLocalScreen((screen) => {
      if (followRevision !== this.displayFollowRevision || !this.canSyncVirtualLayout
        || !this.foreground || !this.virtualDisplayEditable || this.virtualDisplay !== status
        || this.sid !== sid || this.virtualDisplayChoice !== choice) return;
      const size = extensionResolution({ local: true, width: "", height: "" }, screen);
      if (size) apply({ ...choice, ...size });
    });
  }

  get extensionOrientation(): Orientation {
    return this.extension?.follow ? "follow"
      : this.extension && this.extension.width > this.extension.height ? "landscape" : "portrait";
  }

  setExtensionOrientation(mode: Orientation) {
    if (!this.extension || !this.extensionRotatable || this.extensionState !== "on") return;
    this.extension = { ...this.extension, follow: mode === "follow" };
    if (mode !== "follow") this.orientExtension(mode === "landscape");
    this.emit();
  }

  setExtensionPosition(position: ExtensionPosition) {
    if (!this.extension || !this.extensionPositionSupported || this.extensionShared || this.extensionState !== "on"
      || this.sid === null || this.disposed || this.state !== "live" || this.extension.position === position) return;
    this.command({ cmd: "positionExtension", sid: this.sid, position });
  }

  /** 实际方向以被控端确认的为准，重连也用它。 */
  orientExtension(landscape: boolean) {
    if (!this.extension || !this.extensionRotatable || this.extensionState !== "on"
      || this.sid === null || this.disposed || this.state !== "live"
      || (this.extension.width > this.extension.height) === landscape) return;
    this.command({ cmd: "orientExtension", sid: this.sid, landscape });
  }

  /**
   * 打开 / 关闭对方的防窥模式。先显示成正在打开 / 已关闭，对方换好了再说（换成虚拟显示器要几秒）。
   * 还没连上时只记下来，连上时在连接选项里告诉对方
   */
  setPrivacy(on: boolean) {
    if (this.mode !== "desktop") return;
    if (on) this.setAnnotating(false);
    this.privacyWanted = on;
    if (this.sid !== null && this.privacyState !== null) {
      this.command({ cmd: "privacy", sid: this.sid, on });
      this.privacyState = on ? "starting" : "off";
      this.privacyDetail = null;
      this.privacyWarning = false;
    }
    this.emit();
  }
  get micLive(): boolean {
    return this.micCapturing && this.micState === "ready";
  }

  private syncMic() {
    // Selected specific device becomes invalid with the peer state (not ready means unsupported, or leaving ready after being ready):
    // Clear the local selection before computing want, so we can send close and stop capture once; a late ready won't reopen on its own.
    // Default device keeps the original behavior (open while preparing, retry after failure, auto-resume after recovery).
    const selected = this.micDevice;
    if (selected !== null && (this.micState === "unsupported" || (this.micCapturing && this.micState !== "ready"))) {
      this.micDevice = null;
      this.micEnabled = false;
    }
    const allowed = this.micDevice === null || this.selectedCaptureAllowed();
    const want = this.micEnabled && !this.inputProtectionWarning && this.foreground && this.sid !== null && !this.disposed
      && this.micState !== null && this.micState !== "unsupported" && allowed;
    if (want !== this.micOn && this.sid !== null) this.command({ cmd: "mic", sid: this.sid, enabled: want });
    this.micOn = want;
    const capture = want && this.micState === "ready" && this.peripheralApproved("media.mic");
    if (capture === this.micCapturing) return;
    this.micCapturing = capture;
    if (!capture) {
      this.micCaptureAttempt = undefined;
      this.mic?.stop();
      return;
    }
    const deviceId = this.micDevice;
    const attempt = this.micCaptureAttempt = Symbol();
    const current = () => this.micCapturing && !this.disposed && this.micCaptureAttempt === attempt;
    const start = (mic: MicCapture) => {
      if (!current()) return;
      const started = deviceId === null ? mic.start() : mic.start(deviceId);
      started.catch((e: unknown) => {
        if (current()) this.micFailed(typeof e === "string" ? (e as MicError) : "failed");
      });
    };
    if (this.mic) start(this.mic);
    else void this.micEntryPromise().then(() => {
      if (this.mic) start(this.mic);
    }).catch(() => {
      if (current()) this.micFailed("unsupported");
    });
  }

  private micFailed(e: MicError) {
    this.micCapturing = false;
    this.micCaptureAttempt = undefined;
    this.mic?.stop();
    this.micError = e;
    this.micEnabled = false;
    this.micDevice = null;
    this.syncMic();
    this.emit();
  }

  setAudioEnabled(v: boolean) {
    this.audioEnabled = v;
    if (v && this.notice?.kind === "noOpus") this.notice = null;
    this.syncAudio();
    this.emit();
  }

  setHostMute(on: boolean) {
    if (this.viewOnly || this.application || this.hostMute === null || this.disposed) return;
    this.hostMuteWanted = on;
    if (this.sid !== null) this.command({ cmd: "hostMute", sid: this.sid, on });
  }

  /** 音画同步开关：打开后画面会推迟到与声音对齐（操作反馈也会跟着变慢） */
  setAvSync(v: boolean) {
    this.avSync = v;
    this.applySyncState(false);
    this.emit();
  }

  /** 同步只在开关打开且正在播放声音时生效；不生效时排队的画面立即显示，声音也不再为画面额外等待 */
  private applySyncState(notify = true) {
    this.syncOn = this.avSync && this.audioOn;
    this.view.setSync(this.syncOn);
    this.updateNative(notify);
  }

  private syncAudio() {
    const want = this.audioEnabled && this.foreground && this.sid !== null && !this.disposed;
    if (want === this.audioOn) return;
    this.audioOn = want;
    if (want) this.audio.enable();
    else this.audio.disable();
    this.applySyncState();
    // 关闭时也通知被控端停止采集，不占带宽
    if (this.sid !== null) this.command({ cmd: "audio", sid: this.sid, enabled: want });
    // 被控端不再采集，之前"无法采集声音"的状态也就作废了（再打开时它会重新报告）
    if (!want) this.clearAudioError();
  }

  private clearAudioError() {
    const shown = this.notice?.kind === "audioFailed";
    if (this.audioError === null && !shown) return;
    this.audioError = null;
    if (shown) this.notice = null;
    this.emit();
  }

  private syncPopoutInput() {
    const live = !this.tabHidden && !this.annotating && !this.viewOnly && this.state === "live"
      && this.sid !== null && !this.disposed && (!this.application || this.appInteractive);
    for (const { input, popout, name } of this.popouts.values()) {
      const enabled = live && !popout.closed && !popout.hidden && !popout.win?.closed &&
        this.shown.some((index, stream) => this.canvasHome[stream] === popout && this.displays[index]?.name === name);
      if (input.interactive !== enabled) input.interactive = enabled;
    }
  }

  setTabHidden(hidden: boolean) {
    if (this.tabHidden === hidden) return;
    this.tabHidden = hidden;
    if (hidden && (this.micDevice !== null || this.cameraDevice !== null)) {
      if (this.micDevice !== null) {
        this.micDevice = null;
        this.micEnabled = false;
      }
      if (this.cameraDevice !== null) {
        this.cameraDevice = null;
        if (this.cameraEnabled) this.setCameraEnabled(false);
        else {
          this.cameraActive = false;
          this.camera?.stop();
        }
      }
      this.syncMic();
    }
    if (hidden) {
      // Discard queued input on every surface before sending a single session-wide release.
      for (const input of this.inputs) {
        input.interactive = false;
        input.reset();
      }
      for (const d of this.popouts.values()) d.app?.cancel();
      if (this.sid !== null && !this.disposed && !this.viewOnly && (!this.extension || this.extensionState === "on")) {
        this.command({ cmd: "input", sid: this.sid, events: [{ type: "releaseAll" }] });
      }
      this.setInteractive(false);
    }
    this.emit();
  }

  setInteractive(v: boolean) {
    v = v && !this.tabHidden;
    // 主画面仍可放大、滚动、增强；仅关闭发往对方的输入。
    const changed = this.interactive !== v;
    this.interactive = v;
    if (!v) this.setAnnotating(false);
    this.input.interactive = v && !this.viewOnly && !this.annotating;
    if (!v) this.releaseAll();
    this.syncGamepads();
    this.layout();
    if (changed && typeof textSendBuildAllowed !== "undefined" && this.typedTextBuildAllowed()) this.emit();
  }

  private clearQualityConnection() {
    this.hostPowerBinding = null;
    this.cancelHostPowerRequests(new Error("host power request cancelled: connection reset or closed"));
    this.fileTransferState = null;
    this.captureApprovalState = null;
    this.resetPeripheralStates();
    this.watermarkBinding = null;
    this.invalidateFrameRates(false);
    this.rateBoundary = undefined;
    this.qualityConnectionId = null;
    this.qualityHello = false;
    this.presetBaseline = null;
  }

  get qualityConnection(): number | null {
    return this.state === "live" && this.sid !== null && !this.disposed && this.qualityHello
      ? this.qualityConnectionId : null;
  }

  get qualityBeforePreset(): QualitySettings | null {
    return this.qualityConnection !== null && this.presetBaseline ? { ...this.presetBaseline } : null;
  }

  applyQualityPreset(next: QualitySettings): void {
    if (this.qualityConnection === null) return;
    const { fps, bitrateKbps, maxShort, adaptive } = next;
    const { codec } = this.settings;
    const settings = { fps, bitrateKbps, maxShort, adaptive, codec };
    if (sameUserQuality(this.settings, settings)) return;
    if (!this.presetBaseline) {
      const { fps, bitrateKbps, maxShort, adaptive } = this.settings;
      this.presetBaseline = { fps, bitrateKbps, maxShort, adaptive, codec };
    }
    this.commitSettings(settings);
  }

  restoreQualityPreset(): void {
    if (this.qualityConnection === null || !this.presetBaseline) return;
    const baseline = this.presetBaseline;
    this.presetBaseline = null;
    if (sameUserQuality(this.settings, baseline)) {
      this.emit();
      return;
    }
    this.commitSettings(baseline);
  }

  updateSettings(s: QualitySettings, source: "user" | "codec" | "fallback" = "user") {
    const reports = this.qualityReports;
    const selectsCodec = source === "codec" || (source === "user" && s.codec !== this.settings.codec);
    const selectionChanged = selectsCodec && reports?.selectedCodec !== s.codec;
    if (reports && selectionChanged) reports.selectedCodec = s.codec;
    if (this.presetBaseline && sameUserQuality(this.settings, s)) {
      if (reports && selectionChanged) this.emit();
      return;
    }
    this.presetBaseline = null;
    this.commitSettings(s, source === "fallback" && !reports?.encoderCodec && !this.lastFpsSequence && !this.nativePrepared);
  }

  private commitSettings(s: QualitySettings, initialFallback = false) {
    if (!sameUserQuality(this.settings, s) && !initialFallback) this.invalidateFrameRates();
    const codecChanged = this.settings.codec !== s.codec;
    this.settings = s;
    this.pushSettings();
    if (codecChanged) {
      this.nativeFailures = 0;
      clearTimeout(this.nativeRetry);
      this.nativeRetry = undefined;
      this.updateNative(false);
    }
    this.emit();
    this.onSettingsChange?.(this);
  }

  /**
   * 知道对方支持哪些格式之后：当前选的格式双方不是都支持时，按优先级（AV1 > HEVC > H.264）换成能用的里最好的。
   * 例如 Mac 被控端没有 AV1 编码器：请求 AV1 时对方自己只会回退到 H.264，这里改为请求 HEVC。
   */
  private fitCodec() {
    const decoders = this.application ? store.get().webDecoders : store.get().decoders;
    if (codecUsable(this.settings.codec, decoders, this.hostCodecs)) {
      // 已保存的手动编码偏好等对方明确声明支持后才发送。
      if (this.settings.codec === "av1High" || this.settings.codec === "riv") this.refreshCodec();
      return;
    }
    const codec = bestCodec(decoders, this.hostCodecs);
    if (codec) this.updateSettings({ ...this.settings, codec }, "fallback");
    else {
      this.notice = { kind: "noCommonCodec" };
      this.emit();
    }
  }

  /**
   * 实际发给被控端的画质：暂停和后台限速放在同一份设置里，旧端忽略暂停标记也能限速。
   * 分辨率不超过画面的显示区域另外按每一路说（view 命令，见 updateView），
   * 对方和这里的短边上限取较严的
   */
  private effectiveSettings(): QualitySettings {
    const s = { ...this.settings };
    // 握手、初始化和回退期间仍由 Worker 负责画面。只有收到 prepared 后才请求原生专属格式。
    const { webDecoders } = store.get();
    if (((s.codec === "av1High" || s.codec === "riv") && !codecUsable(s.codec, webDecoders, this.hostCodecs)) ||
        (!this.nativePrepared && !webDecoders.includes(s.codec))) {
      s.codec = bestCodec(webDecoders, this.hostCodecs) ?? s.codec;
    }
    delete s.rivVideoMask;
    if (s.codec === "riv") {
      s.rivVideoMask = rivVideoMask(this.rivDecoders.filter((c) => webDecoders.includes(c)));
    }
    // 游戏模式：让对方把光标画进画面里（本机指针锁定着、不显示，看到的就是对方真实的光标）。它跟着鼠标模式走，
    // 不算画质：保存的画质里就算带着也不用
    delete s.drawCursor;
    if (this.viewOnly || this.input.mode === "game") s.drawCursor = true;
    delete s.videoPaused;
    if (this.videoMode === "paused") s.videoPaused = true;
    if (this.videoMode !== "active" && s.fps > BACKGROUND_FPS) {
      // 保持每帧的字节预算不变：只降帧率时，恒定码率编码器会把静止画面的补帧也填得很大。
      s.bitrateKbps = Math.max(MIN_BITRATE_KBPS, Math.round(s.bitrateKbps * BACKGROUND_FPS / s.fps));
      s.fps = BACKGROUND_FPS;
    }
    return s;
  }

  private pushSettings() {
    if (this.sid === null) return;
    const settings = this.effectiveSettings();
    if (settings.codec !== this.requestedCodec) this.presetBaseline = null;
    this.requestedCodec = settings.codec;
    this.requestedRivMask = settings.rivVideoMask;
    if (this.qualityReports) {
      if (this.qualityReports.requestedFps !== settings.fps) this.invalidateFrameRates();
      this.qualityReports.requestedCodec = settings.codec;
      this.qualityReports.requestedFps = settings.fps;
    }
    this.command({ cmd: "settings", sid: this.sid, settings });
  }

  private refreshCodec() {
    const s = this.effectiveSettings();
    if (s.codec !== this.requestedCodec || s.rivVideoMask !== this.requestedRivMask) this.pushSettings();
  }

  /** 只看对方的第 index 个显示器（它在单独的窗口里的话先放回来） */
  selectDisplay(index: number) {
    if (this.extension) return;
    const d = this.displays[index];
    if (d && this.isPopped(index)) this.dockDisplay(index);
    if (!d || (!this.allDisplays && this.wantName === d.name && this.currentDisplay === index)) return;
    this.releaseAll();
    this.allDisplays = false;
    this.wantName = d.name;
    this.updateView(true);
    this.emit();
  }

  /** 能同时看对方所有的显示器：对方有不止一个显示器，也能同时发好几路画面 */
  get canShowAll(): boolean {
    return !this.extension && this.displays.length > 1 && this.maxStreams > 1;
  }

  /** 同时看对方所有的显示器（每个显示器一路画面，按它们在对方桌面上的位置拼在一起）/ 只看一个 */
  setAllDisplays(on: boolean) {
    if (this.extension || this.allDisplays === on) return;
    this.releaseAll();
    this.allDisplays = on;
    this.updateView(true);
    this.emit();
  }

  get canStoreMonitorLayout(): boolean {
    return !this.application && !this.extension;
  }

  get hasMonitorLayout(): boolean {
    return this.monitorLayout !== null;
  }

  private closeOpeningMonitor(name: string) {
    const popout = this.opening.get(name);
    if (!popout) return;
    this.opening.delete(name);
    this.invalidateFrameRates();
    popout.close();
  }

  private invalidateMonitorConnection() {
    if (!this.canStoreMonitorLayout) return;
    ++this.monitorConnection;
    ++this.layoutRevision;
    for (const [name, popout] of this.opening) {
      if (!this.disposed && this.automaticOpenings.has(popout) && !popout.closed && !popout.win.closed) {
        this.interruptedOpenings.add(name);
        this.layoutRestorePending = true;
      } else if (!this.disposed && this.restoreOpenings.has(popout)) {
        this.monitorLayoutWarning = true;
      }
      this.closeOpeningMonitor(name);
    }
  }

  async saveMonitorLayout(): Promise<"saved" | "partial" | "failed"> {
    const selected = this.displays[this.wanted()[0]]?.name;
    const sid = this.sid;
    if (!this.canStoreMonitorLayout || this.disposed || this.state !== "live" || sid === null
      || !selected || this.opening.size || this.viewerFitTicket) return "failed";
    const revision = ++this.layoutRevision;
    const { allDisplays: all, scaleMode: mode, zoom, maxStreams } = this;
    const displaysMatch = displaySnapshot(this.displays);
    const capture = await captureMonitorWindows(this.popouts, (popout) => captureWindowPlacement(popout, api.kind === "desktop"));
    const windows = capture?.();
    if (!windows || !displaysMatch(this.displays) || this.viewerFitTicket || this.disposed || revision !== this.layoutRevision
      || this.state !== "live" || this.sid !== sid || this.displays[this.wanted()[0]]?.name !== selected
      || this.allDisplays !== all || this.scaleMode !== mode || this.zoom !== zoom || this.maxStreams !== maxStreams || this.opening.size) return "failed";
    const layout = { selected, all, mode, zoom, windows };
    try {
      globalThis.localStorage.setItem(monitorLayoutKey(this.server, this.code), JSON.stringify(layout));
    } catch {
      return "failed";
    }
    this.monitorLayout = layout;
    this.interruptedOpenings.clear();
    this.layoutRestorePending = false;
    this.initialWebLayoutPending = false;
    this.monitorLayoutWarning = false;
    this.emit();
    return windows.some((w) => !w.placement) ? "partial" : "saved";
  }

  private restorePendingMonitorWindows() {
    if (this.layoutRestorePending && this.foreground && this.state === "live"
      && this.sid !== null && this.displayConnection === this.monitorConnection && this.displays.length) {
      this.applyMonitorLayout(true);
    }
  }

  restoreMonitorLayout() {
    this.applyMonitorLayout(false);
  }

  private applyMonitorLayout(automatic: boolean) {
    const layout = this.monitorLayout;
    if (!layout || !this.canStoreMonitorLayout || this.disposed || this.state !== "live"
      || this.sid === null || !this.displays.length) return;
    this.layoutRestorePending = false;
    this.initialWebLayoutPending = false;
    const revision = ++this.layoutRevision;
    for (const [name, { popout }] of this.popouts) {
      if (popout.closed || popout.win.closed) this.dropPopout(name);
    }
    // Resume only unfinished windows. Keep the current selection, scale and other windows.
    const retry = automatic && this.interruptedOpenings.size > 0;
    const pending = layout.windows.filter(({ display }) => this.interruptedOpenings.has(display));
    this.interruptedOpenings.clear();
    if (retry) {
      if (!this.displays.some((d) => d.name === layout.selected)) this.monitorLayoutWarning = true;
      const { wantName, allDisplays } = this;
      const current = this.displays[this.wanted()[0]].name;
      const attached = this.displays.filter((_, i) => !this.isPopped(i));
      const requested = new Set(pending.map((w) => w.display));
      // Leave one stream for the main window without filling spare slots with other displays.
      let main = current;
      if (allDisplays && (requested.has(current) || !attached.some((d) => d.name === current))) {
        main = attached.find((d) => !requested.has(d.name))?.name
          ?? attached.find((d) => d.name === current)?.name ?? attached[0]?.name ?? current;
      }
      try {
        this.wantName = main;
        this.allDisplays = false;
        for (const { display, placement } of pending) {
          if (this.opening.has(display) || this.popouts.has(display)) continue;
          const index = this.displays.findIndex((d) => d.name === display);
          if (index < 0 || !this.popOut(index, { placement, revision, retry: true })) this.monitorLayoutWarning = true;
        }
      } finally {
        this.wantName = wantName;
        this.allDisplays = allDisplays;
      }
      this.popoutsChanged();
      return;
    }
    const { selected, windows } = resolveMonitorLayout(layout, this.displays, Math.min(this.maxStreams, MAX_STREAMS));
    this.monitorLayoutWarning = selected !== layout.selected || windows.length !== layout.windows.length;
    const retained = new Set(windows.map((w) => w.display));
    for (const name of this.opening.keys()) this.closeOpeningMonitor(name);
    for (const name of [...this.popouts.keys()]) if (!retained.has(name)) this.dropPopout(name);

    this.releaseAll();
    // Reserve a main display while canPopOut checks each window, even when the selection is detached.
    this.wantName = selected && retained.has(selected)
      ? this.displays.find((d) => !retained.has(d.name))?.name ?? selected
      : selected;
    this.allDisplays = false;
    for (const { display, placement } of windows) {
      const existing = this.popouts.get(display)?.popout;
      if (existing) {
        this.restoreMonitorWindow(display, existing, placement, revision);
        continue;
      }
      const index = this.displays.findIndex((d) => d.name === display);
      if (!this.popOut(index, { placement, revision, automatic })) this.monitorLayoutWarning = true;
    }
    this.wantName = selected;
    this.allDisplays = layout.all;
    this.setScaleMode(layout.mode, layout.zoom, false);
    this.popoutsChanged();
  }

  resetMonitorLayout(): boolean {
    if (!this.canStoreMonitorLayout || this.disposed) return false;
    try {
      globalThis.localStorage.removeItem(monitorLayoutKey(this.server, this.code));
    } catch {
      return false;
    }
    ++this.layoutRevision;
    this.monitorLayout = null;
    this.interruptedOpenings.clear();
    this.layoutRestorePending = false;
    this.initialWebLayoutPending = false;
    this.monitorLayoutWarning = false;
    for (const name of this.opening.keys()) this.closeOpeningMonitor(name);
    for (const name of [...this.popouts.keys()]) this.dropPopout(name);
    this.releaseAll();
    this.wantName = (this.displays.find((d) => d.primary) ?? this.displays[0])?.name ?? null;
    this.allDisplays = false;
    this.setScaleMode("fit", 1, false);
    this.onDisplaySettingsChange?.({ viewStyle: null });
    this.popoutsChanged();
    return true;
  }

  private restoreMonitorWindow(name: string, popout: Popout, placement: WindowPlacement | null, revision: number) {
    const sid = this.sid;
    const connection = this.monitorConnection;
    const active = () => this.monitorConnection === connection && this.sid === sid && sid !== null
      && this.state === "live" && !this.disposed && this.layoutRevision === revision
      && this.popouts.get(name)?.popout === popout && !popout.closed && !popout.win.closed;
    const failed = () => {
      if (!active()) return;
      this.monitorLayoutWarning = true;
      this.emit();
    };
    if (!active()) return;
    if (!placement || popout.fullscreen || popout.hidden) return failed();
    void applyWindowPlacement(popout, placement, api.kind === "desktop", active).then((applied) => {
      if (!applied) failed();
    }, failed);
  }

  get appInteractive(): boolean {
    return this.appReady && (this.appState === "active" || this.appState === "inactive");
  }

  private canSendInput() {
    return !this.tabHidden && !this.viewOnly && (!this.extension || this.extensionState === "on")
      && this.sid !== null && !this.disposed;
  }

  private applicationOwner() {
    if (!this.application) return;
    const selection = this.appSelection;
    const id = this.appWindow?.id;
    const sid = this.sid;
    const connection = this.monitorConnection;
    return () => selection !== undefined && this.appSelection === selection && this.appWindow?.id === id
      && sid !== null && this.sid === sid && this.monitorConnection === connection && this.state === "live" && !this.disposed;
  }

  private releaseApplicationInput() {
    for (const input of this.inputs) input.reset();
    if (this.canSendInput() && this.appInteractive && this.sid !== null) {
      this.command({ cmd: "input", sid: this.sid, events: [{ type: "releaseAll" }] });
    }
  }

  private clearApplication() {
    this.appSelection = undefined;
    this.invalidateFrameRates(!!this.appWindow);
    clearTimeout(this.viewTimer);
    this.appFirstSeq = undefined;
    this.appReady = false;
    this.appPopupBlocked = false;
    this.appState = null;
    this.appWindow = null;
    this.appWindows = [];
    this.sentView = null;
    this.encoder = null;
    if (this.qualityReports) {
      this.qualityReports.encoderCodec = null;
    }
    this.input.reset();
    this.dockDisplay(0);
    this.displays = [];
    // 下一窗口第一帧确认之前，不能让 layoutMain 再显示旧画布（包括已断开的连接）。
    this.canvases[0].remove();
    this.canvasHome[0] = null;
  }

  private setApplication(w: AppWindow) {
    if (this.appWindow?.id !== w.id) this.invalidateFrameRates();
    this.appWindow = w;
    this.displays = [{ index: 0, name: `app:${w.id}`, x: 0, y: 0, width: w.width, height: w.height, primary: true }];
  }

  private onApplications(ev: Extract<SessionEvent, { type: "applications" }>) {
    if (ev.state === "active" || ev.state === "inactive" || ev.state === "minimized") {
      const w = ev.windows[0];
      // 用户已经退回列表：忽略与命令交错到达的窗口更新。
      if (!w || w.id !== this.appWindow?.id) return;
      const app = this.popouts.get(this.displays[0].name)?.app;
      if (this.appFirstSeq !== ev.firstSeq || ev.state === "minimized") {
        if (this.appInteractive) this.releaseApplicationInput();
        app?.cancel();
      }
      if (ev.state !== "minimized") app?.update(w);
      else if (this.appInteractive) app?.minimize();
      this.setApplication(w);
      if (this.appFirstSeq !== ev.firstSeq || (this.appState === "minimized") !== (ev.state === "minimized")) {
        this.invalidateFrameRates();
      }
      this.appState = ev.state;
      if (this.appFirstSeq !== ev.firstSeq) {
        this.appFirstSeq = ev.firstSeq;
        this.frames[0] = { w: w.width, h: w.height };
        this.placeCanvases([0], true);
      }
      this.layout();
      this.updateView();
      return;
    }
    this.clearApplication();
    this.appWindows = ev.windows;
    this.appState = ev.state;
  }

  /** 由用户点击触发，先开本地窗口以保留浏览器的用户激活；被拦截时继续在标签页里操作。 */
  selectApplication(id: number, separate: boolean) {
    const w = this.appWindows.find((item) => item.id === id);
    if (!this.application || !w || this.appWindow || this.sid === null || this.state !== "live") return;
    this.appWindows = [];
    this.appState = null;
    this.appSeparate = separate;
    this.appSelection = Symbol();
    this.setApplication(w);
    if (separate) this.appPopupBlocked = !this.popOut(0);
    this.command({ cmd: "application", sid: this.sid, window: id });
    this.emit();
  }

  listApplications() {
    if (!this.application || this.sid === null || this.state !== "live") return;
    if (this.appInteractive) this.releaseApplicationInput();
    this.clearApplication();
    this.command({ cmd: "application", sid: this.sid, window: null });
    this.emit();
  }

  activateApplication() {
    if (this.appWindow && this.sid !== null) {
      this.requestActivation();
      if (this.isPopped(0)) this.focusPopout(0);
      else this.focus();
    }
  }

  private requestActivation() {
    if (this.appWindow && this.sid !== null && this.state === "live" && !this.disposed) {
      this.command({ cmd: "application", sid: this.sid, window: this.appWindow.id });
    }
  }

  /** 放在单独窗口里的显示器（第几个）和它们的窗口：界面在这些窗口里画工具栏（PopoutView） */
  get popoutWindows(): { display: number; popout: Popout; gamePaused: boolean }[] {
    const out: { display: number; popout: Popout; gamePaused: boolean }[] = [];
    for (const d of this.popouts.values()) {
      const display = this.displays.findIndex((x) => x.name === d.name);
      if (display >= 0) out.push({ display, popout: d.popout, gamePaused: !this.viewOnly && d.input.gamePaused });
    }
    return out;
  }

  /** 第 index 个显示器放在单独的窗口里了（或者正在打开） */
  isPopped(index: number): boolean {
    const name = this.displays[index]?.name;
    return name !== undefined && (this.popouts.has(name) || this.opening.has(name));
  }

  /** Keep a visible main stream when detaching a desktop display. */
  canPopOut(index: number): boolean {
    if (typeof __RETE_APP_LOCK_MS__ !== "undefined" && __RETE_APP_LOCK_MS__ !== null) return false;
    if (this.application) return index === 0 && !!this.appWindow && this.state === "live" && !this.isPopped(0);
    if (this.extension || this.sid === null || !this.displays[index] || this.state !== "live" || this.isPopped(index)
      || this.popouts.size + this.opening.size >= Math.min(this.maxStreams, MAX_STREAMS) - 1) return false;
    const want = this.wanted();
    if (want.includes(index)) return want.filter((i) => !this.isPopped(i)).length > 1;
    const pending = [...this.opening.keys()].filter((name) => !want.some((i) => this.displays[i].name === name));
    return want.length + pending.length < Math.min(this.maxStreams, MAX_STREAMS);
  }

  /** Open under user activation and attach once ready. */
  popOut(index: number, restore?: { placement: WindowPlacement | null; revision: number; automatic?: boolean; retry?: boolean }): boolean {
    if (!this.canPopOut(index)) return false;
    const name = this.displays[index].name;
    const sid = this.sid;
    const connection = this.monitorConnection;
    const owner = this.applicationOwner();
    const popout = Popout.open(this.appWindow?.title || this.hostName || this.code, this.appWindow ?? undefined);
    if (!popout) return false;
    this.opening.set(name, popout);
    this.invalidateFrameRates();
    if (restore?.automatic) this.automaticOpenings.add(popout);
    if (restore) this.restoreOpenings.add(popout);
    popout.onClosed = () => {
      if (this.opening.get(name) === popout) {
        this.opening.delete(name);
        this.invalidateFrameRates();
        if (this.application) this.appPopupBlocked = true;
        if (restore && restore.revision === this.layoutRevision && !this.disposed) this.monitorLayoutWarning = true;
      }
      this.emit();
    };
    popout.onReady = () => {
      if (this.opening.get(name) !== popout) return;
      this.opening.delete(name);
      if (this.disposed || popout.closed || popout.win.closed || this.popouts.has(name)
        || !this.displays.some((d) => d.name === name)
        || (owner ? !owner() : this.monitorConnection !== connection || this.state !== "live"
          || sid === null || this.sid !== sid)) {
        this.invalidateFrameRates();
        if (restore && restore.revision === this.layoutRevision && !this.disposed) this.monitorLayoutWarning = true;
        popout.close();
        this.emit();
      } else {
        this.attachPopout(name, popout);
        if (restore) this.restoreMonitorWindow(name, popout, restore.placement, restore.revision);
      }
    };
    this.emit();
    return true;
  }

  /** 弹出窗口准备好了：这个显示器的画面换过去，挂上鼠标键盘 */
  private attachPopout(name: string, popout: Popout) {
    this.appPopupBlocked = false;
    if (this.application) popout.root.classList.add("application");
    const owner = this.applicationOwner();
    const current = (): boolean => this.popouts.get(name) === d && !popout.closed && !popout.win?.closed && (!owner || owner());
    const input = this.newInput(popout.screen, (x, y) => this.locatePopout(popout, x, y), () => current() && !popout.hidden);
    if (store.get().softwareCursor) input.cursor.attach(popout.root);
    const d: Detached = { name, popout, input };
    this.popouts.set(name, d);
    input.setMode(this.input.mode, false);
    input.setRemoteCursorHidden(!this.cursorVisible);
    this.invalidateFrameRates();
    const frames = api.popouts;
    if (this.application && this.appWindow && frames) {
      popout.root.classList.add("seamless");
      const bind = (WindowClass: typeof ApplicationWindow) => {
        const window = this.appWindow;
        if (!current() || !window) return;
        d.app = new WindowClass(window, popout.viewport, (action) => {
          if (current()) void frames.app(popout.label, action).catch(() => {});
        }, (size) => {
          if (!current() || !this.canSendInput() || this.sid === null || !this.appInteractive || popout.hidden) return false;
          this.command({ cmd: "application", sid: this.sid, window: window.id, size });
          return true;
        });
        input.windowDrag = d.app;
      };
      if (this.appWindowClass) bind(this.appWindowClass);
      else void this.appRemote().then((entry) => bind(entry.ApplicationWindow)).catch(() => {});
      // 切到另一个应用后，用户用 Alt+Tab 切回来也应能直接打字；不要在后台反复抢焦点。
      popout.onFocus = () => {
        if (current() && !this.tabHidden && this.appState === "inactive") this.requestActivation();
      };
    }
    popout.onClosed = () => {
      if (this.popouts.get(name) !== d) return;
      this.dropPopout(name);
      this.popoutsChanged();
    };
    popout.onResize = () => {
      if (!current()) return;
      if (!popout.hidden && (!owner || this.appInteractive)) d.app?.resized(popout.viewport);
      this.layout();
    };
    popout.onVisibilityChange = () => {
      if (!current()) return;
      this.syncVideo();
      this.syncPopoutInput();
      if (popout.hidden) {
        if (owner) this.releaseApplicationInput();
        d.app?.cancel();
      } else if (d.app) {
        d.app.restored(popout.viewport);
        if (!this.tabHidden && this.appState === "minimized") this.requestActivation();
      }
    };
    popout.onChange = () => {
      if (!current()) return;
      this.applyCursor();
      this.emit();
    };
    if (owner) this.releaseApplicationInput();
    else this.releaseAll();
    this.popoutsChanged();
    popout.focus();
  }

  /** 关掉 name 的弹出窗口（不重新摆画面，调用的地方接着摆）。在那边按着的键、鼠标键让对方都放开 */
  private dropPopout(name: string) {
    const d = this.popouts.get(name);
    if (!d) return;
    this.popouts.delete(name);
    this.invalidateFrameRates();
    d.app?.cancel();
    d.input.dispose();
    d.popout.onClosed = null;
    d.popout.onFocus = null;
    d.popout.onResize = null;
    d.popout.onVisibilityChange = d.popout.onChange = null;
    d.popout.close();
    if (!this.application) this.releaseAll();
    else if (this.appSelection) this.releaseApplicationInput();
    // 远端拔掉显示器也会走这里，不一定经过 popoutsChanged。
    this.syncVideo();
  }

  /** 弹出 / 放回了显示器：重新摆好画面，马上告诉对方看哪几个、每一路要多大 */
  private popoutsChanged() {
    this.placeCanvases(this.wanted());
    this.layout();
    this.updateView(true);
    this.syncVideo(false);
    this.emit();
  }

  /** Return a detached display to the main window. */
  dockDisplay(index: number) {
    const name = this.displays[index]?.name;
    if (name === undefined) return;
    const opening = this.opening.get(name);
    if (opening) {
      this.opening.delete(name);
      this.invalidateFrameRates();
      opening.close();
    }
    if (!this.popouts.has(name)) return this.emit();
    this.dropPopout(name);
    this.popoutsChanged();
  }

  /** 切到第 index 个显示器的弹出窗口 */
  focusPopout(index: number) {
    const name = this.displays[index]?.name;
    if (name !== undefined) this.popouts.get(name)?.popout.focus();
  }

  setViewOnly(on: boolean) {
    if (this.viewOnlyLocked !== false || this.viewOnlyPending || on === this.viewOnly
      || this.state !== "live" || this.sid === null || this.disposed || this.application || this.extension) return;
    this.viewOnlyPending = true;
    // 收紧权限不用等往返。只有被控端确认后，才能重新接管输入。
    if (on) this.applyViewOnly(true);
    this.command({ cmd: "viewOnly", sid: this.sid, on });
    this.emit();
  }
  private applyViewOnly(on: boolean, newConnection = false) {
    if (on === this.viewOnly) return;
    this.invalidateFrameRates(!newConnection);
    this.watermarkBinding = null;
    this.captureApprovalState = null;
    this.mode = on ? "viewOnly" : "desktop";
    if (on) {
      this.surfaceEpochValue = {};
      this.clearLiveChat();
      this.annotationGeneration = 0;
      this.annotating = false;
      this.cameraDevice = null;
      if (this.cameraEnabled) this.setCameraEnabled(false);
      else if (this.cameraActive) {
        this.cameraActive = false;
        this.camera?.stop();
      }
      this.cameraState = this.cameraError = null;
      for (const input of this.inputs) input.reset();
      this.cursorVisible = true;
      this.cursorInFrame = false;
      this.cursorRaw = null;
      this.remoteFiles = null;
      this.resumeClipboard = this.clipboardSync;
      this.clipboardSync = false;
      this.micEnabled = this.privacyWanted = this.hostMuteWanted = false;
      this.micDevice = null;
      this.micState = this.gamepadState = this.privacyState = this.privacyDetail = this.hostMute = null;
      this.resetVirtualDisplays(false);
      this.hostMuteFailed = this.privacyWarning = this.inputProtectionWarning = false;
      this.syncMic();
      if (this.notice?.kind === "androidNoInput" || this.notice?.kind === "gamepadUnavailable"
        || (this.notice?.kind === "missingPermissions" && !this.notice.screen)) this.notice = null;
    } else {
      this.clipboardSync = this.resumeClipboard;
      this.restoreDisplayPending = !!this.virtualDisplayChoice;
      this.restoreLayoutPending = !!this.virtualLayoutChoice?.length;
    }
    if (this.sid !== null) this.command({ cmd: "clipboardSync", sid: this.sid, enabled: this.clipboardSync });
    this.input.interactive = this.interactive && !on;
    this.syncGamepads();
    this.applyCursor();
    this.pushSettings();
  }

  setClipboardSync(v: boolean) {
    if (this.viewOnly) return;
    this.clipboardSync = v;
    if (this.sid !== null) this.command({ cmd: "clipboardSync", sid: this.sid, enabled: v });
    this.emit();
  }

  /**
   * 这里复制的文件（粘贴、拖到画面上的）：公告给对方，它粘贴时才来取。剪贴板同步关着、还没连上时不发。
   * 返回公告了没有
   */
  offerFiles(files: LocalFiles): boolean {
    if (this.viewOnly || this.sid === null || !this.clipboardSync) return false;
    this.link.offerFiles(this.sid, files).catch((e) => {
      // 对方的版本旧，不支持剪贴板里的文件
      this.notice = { kind: "filesUnsupported" };
      console.warn("can't offer the files", e);
      this.emit();
    });
    return true;
  }

  /** Offer staged files and wait for the link result; false when the session scope changed in flight. */
  async offerStagedFiles(files: LocalFiles): Promise<boolean> {
    if (this.disposed || this.state !== "live" || this.viewOnly || this.viewOnlyPending ||
        this.viewOnlyLocked !== false || !this.clipboardSync || this.sid === null) return false;
    const epoch = this.transportEpoch;
    const quality = this.qualityConnection;
    if (epoch == null || quality === null) return false;
    const sid = this.sid;
    const current = () => !this.disposed && this.state === "live" && !this.viewOnly && !this.viewOnlyPending &&
      this.viewOnlyLocked === false && this.clipboardSync && this.sid === sid &&
      this.transportEpoch === epoch && this.qualityConnection === quality;
    try {
      await this.link.offerFiles(sid, files);
    } catch {
      return false;
    }
    return current();
  }

  /** 把对方复制的文件（remoteFiles）取下来 */
  async downloadRemoteFiles() {
    const offer = this.remoteFiles;
    if (this.viewOnly || !offer || this.sid === null || this.download) return;
    this.download = { done: 0, total: 0 };
    this.emit();
    let last = 0;
    try {
      const { download: downloadFiles } = await this.clipboardFiles();
      const saved = await downloadFiles(this.link, this.sid, offer.clip, offer.items, (done, total) => {
        this.download = { done, total };
        // 进度条不用每一块都刷新
        const now = performance.now();
        if (now - last > 200 || done === total) {
          last = now;
          this.emit();
        }
      });
      if (saved && this.remoteFiles === offer) this.remoteFiles = null;
    } catch (e) {
      const error = typeof e === "string" ? (e as FileError) : "io";
      const name = offer.items.length === 1 ? offer.items[0].path[0] : `${offer.items.length}`;
      this.notice = { kind: "fileError", name, error };
    } finally {
      this.download = null;
      this.emit();
    }
  }

  /** 不要对方复制的文件了（关掉下载的提示） */
  dismissRemoteFiles() {
    this.remoteFiles = null;
    this.emit();
  }

  dismissNotice() {
    if (this.privacyWarning) {
      this.privacyWarning = false;
      this.emit();
      return;
    }
    const kind = this.notice?.kind;
    if (kind === "awdl" || kind === "windowsToGo" || kind === "audioFailed") this.dismissedTips.add(kind);
    this.notice = null;
    this.emit();
  }

  /** 发送一组按键（例如 Win、Alt+Tab 等无法在本地直接按下的组合键） */
  sendCombo(codes: string[]) {
    const evs: InputEvent[] = [];
    for (const code of codes) evs.push({ type: "key", code, down: true });
    for (const code of [...codes].reverse()) evs.push({ type: "key", code, down: false });
    this.enqueue(evs, true);
  }

  /** 系统操作（对方是手机时的返回、主页……；只发对方在 hello 里列出的） */
  sendSystem(action: SystemAction) {
    if (this.hostActions.includes(action)) this.enqueue([{ type: "system", action }], true);
  }

  sendText(text: string) {
    this.input.sendText(text);
  }

  private pendingTypedText?: { toolbar: HTMLElement; connection: number };

  private typedTextBuildAllowed() {
    const managed = (typeof __RETE_APP_LOCK_MS__ !== "undefined" && __RETE_APP_LOCK_MS__ !== null)
      || (typeof __RETE_MANAGED_QUALITY__ !== "undefined" && __RETE_MANAGED_QUALITY__ !== null)
      || (typeof __RETE_BRANDING__ !== "undefined" && __RETE_BRANDING__ !== null)
      || (typeof __RETE_OTP_POLICY__ !== "undefined" && __RETE_OTP_POLICY__ !== null)
      || Boolean(store.get().app?.brandId);
    return (BUILD_PROFILE === "full" || BUILD_PROFILE === "controller")
      && !EXCLUDED_MODULE_IDS.includes("core.controller")
      && !EXCLUDED_MODULE_IDS.includes(api.kind === "desktop" ? "core.ui-shell" : "console.web")
      && textSendBuildAllowed(managed);
  }

  typedTextConnection(toolbar: HTMLElement): number | null {
    const st = store.get();
    const doc = toolbar.ownerDocument;
    const root = this.screen.closest(".session-view");
    return textSendConnection({
      allowed: this.typedTextBuildAllowed(),
      connection: this.hostKey ? this.qualityConnection : null,
      active: !this.tabHidden && this.foreground && !st.consoleHidden && !st.confirm && st.view === this.id
        && st.sessions.find((session) => session.id === st.view) === this && !st.parkedTabs.includes(this)
        && toolbar.isConnected && root !== null && toolbar.parentElement === root,
      interactive: this.interactive && this.mainVideo === "active" && this.mode === "desktop" && !this.extension
        && (this.hostPlatform === "windows" || this.hostPlatform === "mac" || this.hostPlatform === "linux"),
      unlocked: this.viewOnlyLocked === false && !this.viewOnlyPending && !this.annotating
        && !this.pointerLocked && !this.gamePaused && !this.privacyWanted
        && this.notice?.kind !== "missingPermissions" && this.notice?.kind !== "noDisplays",
      focused: doc.visibilityState === "visible" && doc.hasFocus(),
    });
  }

  sendTypedText(toolbar: HTMLElement, connection: number, text: string): boolean {
    if (this.pendingTypedText || !validTypedText(text) || this.typedTextConnection(toolbar) !== connection) return false;
    const pending = { toolbar, connection };
    this.pendingTypedText = pending;
    try {
      this.input.sendText(text);
      return true;
    } catch {
      return false;
    } finally {
      // RemoteInput queues urgent chunks for the current task.
      queueMicrotask(() => { this.pendingTypedText = undefined; });
    }
  }

  get modifierModeAvailable(): boolean {
    return modifierEnabled
      && modifierController !== null && this.mode === "desktop" && isModifierHost(this.hostPlatform);
  }

  get effectiveModifierSwap(): boolean {
    if (modifierEnabled && this.modifierModeAvailable) {
      return effectiveModifierSwap(this.modifierMode, modifierController, this.hostPlatform, this.swapCtrlCommand);
    }
    return this.hostPlatform === "mac" && this.swapCtrlCommand;
  }

  get canSetModifierMode(): boolean {
    if (modifierEnabled && this.modifierModeAvailable && this.canCaptureKeyboard) {
      const state = store.get();
      return !state.consoleHidden && state.view === this.id && state.sessions.includes(this);
    }
    return false;
  }

  setModifierMode(mode: ModifierMode) {
    if (modifierEnabled && this.canSetModifierMode
      && isModifierMode(mode) && this.modifierMode !== mode) {
      this.modifierMode = mode;
      this.onInputSettingsChange?.(this);
      this.emit();
    }
  }

  resetModifierMode() {
    if (modifierEnabled && this.canSetModifierMode && isModifierMode(this.modifierMode)) {
      this.modifierMode = undefined;
      this.onInputSettingsChange?.(this, "reset-modifier");
      this.emit();
    }
  }

  setSwapCtrlCommand(enabled: boolean) {
    if (this.hostPlatform !== "mac" || this.swapCtrlCommand === enabled) return;
    this.swapCtrlCommand = enabled;
    this.onInputSettingsChange?.(this);
    this.emit();
  }

  setShortcutMode(mode: ShortcutMode) {
    if (this.mode !== "desktop" || this.shortcutMode === mode) return;
    this.shortcutMode = mode;
    this.emit();
  }

  get canAnnotate() {
    return this.mode === "desktop" && this.state === "live" && !this.disposed && this.sid !== null
      && this.annotationGeneration > 0 && !this.privacyWanted;
  }

  setAnnotating(on: boolean) {
    if (on === this.annotating || (on && !this.canAnnotate)) return;
    if (!on) this.annotate(this.annotationGeneration, { type: "clear" });
    this.annotating = on;
    if (on) {
      // 包括单独打开的显示器。退出指针锁定，释放之前按着的键，不改变保存的鼠标模式。
      for (const input of this.inputs) {
        input.interactive = false;
        input.releaseAll();
      }
    } else {
      this.input.interactive = this.interactive && !this.viewOnly;
    }
    this.applyCursor();
    this.syncGamepads();
    this.emit();
  }

  /** 不同于鼠标落在缝里时吸附最近的画面，标注必须在实际画面内起笔。 */
  annotationTarget(screen: HTMLElement, x: number, y: number) {
    for (let i = 0; i < this.streamCount; i++) {
      const canvas = this.canvases[i];
      const display = this.displays[this.shown[i]];
      if (!display || !canvas || canvas.parentElement !== screen) continue;
      const r = canvas.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height) {
        return { canvas, display };
      }
    }
  }

  annotate(generation: number, action: Annotation) {
    if (!this.annotating || !this.canAnnotate || generation !== this.annotationGeneration || this.sid === null) return;
    this.command({ cmd: "annotate", sid: this.sid, generation, action });
  }

  /** 等 hello 和连接结果都到了再占用系统快捷键。主画面和独立窗口还要各自判断焦点。 */
  get canCaptureKeyboard() {
    return !this.tabHidden && this.state === "live" && this.sid !== null && !this.disposed && !this.viewOnly && !this.annotating && this.hostPlatform !== "ios"
      && (!this.extension || this.extensionState === "on") && (!this.application || this.appInteractive);
  }

  /** 鼠标模式（见 input.ts） */
  get mouseMode(): MouseMode { return this.input.mode; }
  /** 本机指针锁定在画面上了 */
  get pointerLocked(): boolean { return this.input.locked; }
  /** 游戏模式下指针没锁定：鼠标不发给对方，点一下画面重新锁定（界面上提示一下） */
  get gamePaused(): boolean { return !this.viewOnly && !this.annotating && this.input.gamePaused; }

  /** 换鼠标模式（工具栏的鼠标菜单；快捷键 Ctrl+Alt+Shift+M 由 input.ts 处理）。要在点击里调用：游戏模式马上锁定 */
  setMouseMode(mode: MouseMode) {
    if (this.viewOnly) return;
    this.input.setMode(mode);
    this.focus();
  }

  focus() { if (!this.tabHidden) this.input.focus(); }
  private releaseAll() { this.input.releaseAll(); }
  private enqueue(events: InputEvent[], urgent: boolean) { this.input.enqueue(events, urgent); }
}

/** 放在单独窗口里的一个显示器（见 popout.ts） */
interface Detached {
  /** 显示器的名字 */
  name: string;
  popout: Popout;
  /** 那个窗口里的画面上的鼠标键盘 */
  input: RemoteInput;
  /** 只有桌面版的应用弹窗接管本机窗口的拖动和大小。 */
  app?: ApplicationWindow;
}

/** 光标的一个形状（RGBA，非预乘） */
interface CursorImage {
  w: number;
  h: number;
  hx: number;
  hy: number;
  rgba: Uint8ClampedArray;
  /** 按几种比例缩放好的图片与热点（最近用的在前面） */
  made?: (CursorShape & { scale: number })[];
}

function sameView(a: StreamView[], b: StreamView[]): boolean {
  return a.length === b.length && a.every((v, i) => v.display === b[i].display && v.maxShort === b[i].maxShort);
}

function sameQuality(a: QualitySettings, b: QualitySettings): boolean {
  return sameUserQuality(a, b) && a.rivVideoMask === b.rivVideoMask
    && !!a.drawCursor === !!b.drawCursor && !!a.videoPaused === !!b.videoPaused;
}

function sameUserQuality(a: QualitySettings, b: QualitySettings): boolean {
  return a.fps === b.fps && a.bitrateKbps === b.bitrateKbps && a.maxShort === b.maxShort
    && a.adaptive === b.adaptive && a.codec === b.codec;
}
