// 控制台和控制端服务之间的连接，桌面版和网页版共用：两边只是 WebSocket 的地址不同
// （backend/tauri.ts：本程序只监听 127.0.0.1 的服务；backend/web.ts：rete-web），再加上各自的功能。
//
// 协议见 crates/rete-link/src/console.rs。WebSocket、画面和声音的解码、绘制都在 Worker 里（console-worker.ts），
// 这里（主线程）只处理 JSON：
// * 命令 `{"id", "cmd", ...参数}`；对会话的操作就是 Command。输入这类高频消息不带 id，不等回复。
//   命令都经同一个 Worker、同一条 WebSocket，按调用的先后到达；
// * 会话的画面是一个 canvas：交给 Worker（transferControlToOffscreen）之后由它绘制，这边是 MediaView；
// * 画面确认由 Worker 收到画面时自己发（二进制，见 ack.ts）；
// * 显示的延迟 = 控制端服务到被控端的往返 + 这里到控制端服务的往返（网页版是网络，桌面版是本机）。
import type {
  AppInfo,
  Codec,
  Command,
  ConnectOptions,
  DevicePresence,
  FileEntry,
  FileError,
  Problem,
  ResumeToken,
  SavedDevice,
  ServerState,
  SessionEvent,
  SessionInfo,
} from "./api";
import { validControlCode } from "./connection-form";
import { FILE_ERRORS } from "./file-protocol";
import type { LocalFiles } from "./files";
import type { SessionProviderSet, SessionProviderSource } from "./session-provider-entry.ts";
import { composeSessionServices, type SessionServicesProvider, type SessionServicesSnapshot } from "./session-services.ts";
import { createHostCaptureServices } from "./session-capture-approval.ts";
import { createSessionOcrToolProvider } from "./session-ocr-product.ts";
import { createSessionPrintToolProvider } from "./session-print-product.ts";
import {
  createSessionFileDropBinding,
  type SessionClipboardFilesNegotiation,
  type SessionClipboardFilesNegotiationSource,
  type SessionFileUploadAuthority,
  type SessionFileUploadAuthorization,
} from "./session-file-drop-provider.ts";
import { createSessionWatermarkProvider } from "./session-watermark-provider.ts";
import {
  createRemotePowerProvider,
  type RemotePowerConsent,
  type RemotePowerConsentSource,
  type RemotePowerSession,
  type RemoteSessionPowerProvider,
} from "./remote-power-provider.ts";
import type { SessionPowerAuthorityState, SessionPowerScope } from "./session-power-policy.ts";

/** 读文件时抛出来的东西变成 FileError（不认识的当作读不了） */
function fileError(e: unknown): FileError {
  return typeof e === "string" && (FILE_ERRORS as string[]).includes(e) ? (e as FileError) : "io";
}
import type { AvSyncStats } from "./avsync";
import type { FromWorker, ToWorker } from "./console-worker";
import type { Area, EnhanceLevel } from "./enhance";
import ConsoleWorker from "./console-worker?worker";
import { rivBackend } from "./riv-module";

/** 仅桌面版主窗口，坐标相对 WebView 的宽高。 */
export interface VideoRect { x: number; y: number; w: number; h: number }
export type NativeVideoStatus =
  | { state: "prepared" }
  | { state: "ready"; width: number; height: number }
  | { state: "stats"; decodeMs: number; presentedFps: number; fpsIntervalStartUs?: number }
  | { state: "failed" };

/** 会话的画面在 Worker 里，它告诉主线程的 */
export interface ViewOutput {
  nativeVideo(generation: number, status: NativeVideoStatus): void;
  screenOutput(generation: number, state: import("./api").CameraState): void;
  /** 第 stream 路画面的大小（像素）变了 */
  size(stream: number, w: number, h: number, firstSeq?: number): void;
  /** 光标包（见 media.ts） */
  cursor(pkt: Uint8Array): void;
  /** 本机实际解不了这种格式 */
  undecodable(codec: Codec, rivVideo?: Codec): void;
  /** 实际播放的 Worker 探测到的格式，用来协商 RIV 视频层。 */
  rivDecoders(codecs: Codec[]): void;
  /** 解出了画面（之前的解码问题没了） */
  recovered(): void;
  /** 约每秒一次：平均解码耗时、音画同步 */
  stats(decodeMs: number, sync: AvSyncStats): void;
}

/** 主线程对一个会话的画面（在 Worker 里）的操作 */
export interface MediaView {
  readonly id: number;
  /** 音画同步是否生效（开关打开且正在播放声音） */
  setSync(on: boolean): void;
  /** 声音输出：音频线程的端口（见 audio.ts）；null = 不播放 */
  setAudio(port: MessagePort | null): void;
  /** 本机麦克风：采集它的音频线程的端口（见 mic.ts），Worker 编码之后发给被控端；null = 不发 */
  setMic(port: MessagePort | null): void;
  setCamera(generation: number, port: MessagePort | null): void;
  setScreenOutput(generation: number): void;
  /** 声音时钟（见 avsync.ts）：`localMs` 是主线程 performance.now() 的时基 */
  audioClock(hostUs: number, localMs: number, appliedMs: number): void;
  /** 请被控端给每一路画面编一个关键帧（例如刚切回这个会话）。和解码出错时 Worker 自己要的一起限流 */
  requestKeyframe(): void;
  requestFrameSize(stream: number, recoverFrame?: boolean): void;
  /** 第 stream 路画面（多屏）画在 canvas 上：要看这一路之前交过去（之后主线程不能再画它） */
  addCanvas(stream: number, canvas: HTMLCanvasElement, firstSeq?: number): void;
  /** 第 stream 路画面怎么显示：显示区域（设备像素；null = 1:1 显示）、画面增强的强度（见 enhance.ts） */
  setLayout(stream: number, area: Area | null, enhance: EnhanceLevel): void;
  setNativeVideo(generation: number, rect: VideoRect | null, webDecoders?: Codec[]): void;
  /** 会话关掉了 */
  dispose(): void;
}

type Incoming =
  | { type: "reply"; id: number; ok?: unknown; err?: Problem }
  | { type: "server"; state: ServerState }
  | { type: "event"; ch: number; event: SessionEvent }
  | { type: "nativeVideo"; ch: number; generation: number; status: NativeVideoStatus }
  | { type: "hostOnline"; code: number }
  | { type: "devicePresence"; generation: number; online: number[]; offline: number[] }
  /** 被控端要这里复制的文件（见 files.ts）：列出目录 */
  | { type: "fileList"; sid?: number; offerId?: string; req: number; path: string[] }
  /** 读一块（二进制地答 `3 | req | 错误 | 数据`） */
  | { type: "fileRead"; sid?: number; offerId?: string; req: number; path: string[]; offset: number; len: number };

/** 二进制消息的类型：这里复制的文件的内容（console.rs 的 BINARY_FILE） */
const BINARY_FILE = 3;
const NO_ERROR = 0xffffffff;
/** 最多记着这么多次复制的文件（最新的和之前的：被控端可能还在从之前的那次复制） */
const KEEP_LOCAL = 2;
/** 等一块被控端的文件最多这么久 */
const READ_TIMEOUT_MS = 120_000;

type Pending = { resolve: (v: unknown) => void; reject: (e: Problem) => void; timer: ReturnType<typeof setTimeout> };

interface DeviceWatch {
  server: string;
  devices: { code: number; resume: ResumeToken }[];
  update: (presence: DevicePresence) => void;
  generation?: number;
}

/** 会话的一次连接（connect 时选的 ch） */
interface Chan {
  /** connect 返回之后才知道 */
  sid: number | null;
  view: MediaView | null;
  onEvent: (ev: SessionEvent) => void;
}

/** 与控制端服务的连接断了 */
export const LOST: Problem = { kind: "consoleLost" };
const RECONNECT_MAX_MS = 5000;
const PING_MS = 2000;
const CALL_TIMEOUT_MS = 30_000;
const MAX_PENDING = 128;


function combineSessionToolServices(
  base: SessionServicesProvider | undefined,
  tools: readonly SessionServicesProvider[],
): SessionServicesProvider | undefined {
  const providers = base ? [base, ...tools] : [...tools];
  if (providers.length === 0) return undefined;
  if (providers.length === 1) return providers[0];
  return composeSessionServices(...providers);
}

function combineSurfaceServices(
  watermark: SessionServicesProvider | undefined,
  capture: SessionServicesProvider | undefined,
): SessionServicesProvider | undefined {
  if (!capture) return watermark;
  if (!watermark) return capture;
  let cached: { base: SessionServicesSnapshot; wm: SessionServicesSnapshot | null; out: SessionServicesSnapshot } | null = null;
  return {
    getSnapshot(): SessionServicesSnapshot | null {
      const base = capture.getSnapshot();
      const wm = watermark.getSnapshot();
      if (!base) return wm;
      const watermarkEvidence = wm?.surface?.watermark;
      if (!base.surface || watermarkEvidence === undefined) return base;
      if (cached && cached.base === base && cached.wm === wm) return cached.out;
      const out: SessionServicesSnapshot = Object.freeze({
        ...base,
        surface: Object.freeze({ ...base.surface, watermark: watermarkEvidence }),
      });
      cached = { base, wm: wm ?? null, out };
      return out;
    },
    subscribe(listener: () => void): () => void {
      const offCapture = capture.subscribe(listener);
      try {
        const offWatermark = watermark.subscribe(listener);
        return () => {
          try { offWatermark?.(); } catch { /* best effort */ }
          try { offCapture?.(); } catch { /* best effort */ }
        };
      } catch (error) {
        try { offCapture?.(); } catch { /* best effort */ }
        throw error;
      }
    },
  };
}

function readPowerScope(value: unknown): SessionPowerScope | null {
  if (!value || typeof value !== "object") return null;
  const { ownerId, sessionId, deviceId, connectionEpoch } = value as Partial<SessionPowerScope>;
  if (typeof ownerId !== "string" || ownerId.trim() === "") return null;
  if (typeof sessionId !== "string" || sessionId.trim() === "") return null;
  if (typeof deviceId !== "string" || deviceId.trim() === "") return null;
  if (typeof connectionEpoch !== "number" || !Number.isSafeInteger(connectionEpoch)
      || connectionEpoch < 0) return null;
  return Object.freeze({ ownerId, sessionId, deviceId, connectionEpoch });
}

function stopRemotePower(provider: RemoteSessionPowerProvider): void {
  let retried = false;
  const retry = () => {
    if (retried) return;
    retried = true;
    let pending: Promise<boolean>;
    try {
      pending = Promise.resolve(provider.retryRelease());
    } catch {
      return;
    }
    void pending.catch(() => {});
  };
  let stopped: Promise<boolean>;
  try {
    stopped = Promise.resolve(provider.stop());
  } catch {
    retry();
    return;
  }
  void stopped.then((released) => {
    if (!released) retry();
  }, retry);
}

export class ConsoleLink {
  private readonly url: () => Promise<string>;
  private readonly worker: Worker;
  private readonly pingTimer: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private connected = false;
  transportEpoch = 0;
  private retries = 0;
  private nextId = 1;
  private nextCh = 1;
  private nextView = 1;
  private pending = new Map<number, Pending>();
  private openWaiters: (() => void)[] = [];
  private chans = new Map<number, Chan>();
  private views = new Map<number, ViewOutput>();
  private primarySizeRevision = new Map<number, number>();
  private status: ServerState = { state: "connecting" };
  private statusListeners = new Set<(s: ServerState) => void>();
  private onlineListeners = new Set<(code: number) => void>();
  private deviceWatch?: DeviceWatch;
  private watchGeneration = 0;
  /** 到控制端服务的往返时间（毫秒，平滑后） */
  private rtt: number | null = null;
  /** 这里复制的文件（最新的在后面，见 files.ts） */
  private retiredLegacyNames?: Set<string>;
  private local: { files: LocalFiles; sid: number; offerId: string; legacy: boolean; current: () => boolean; invalidate?: () => void }[] = [];
  /** 在等的被控端的文件的一块 */
  private reads = new Map<number, { resolve: (d: Uint8Array) => void; reject: (e: FileError) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextRead = 1;

  /**
   * Trusted provider source for one live desktop session. File-drop grants stay
   * pinned to the exact channel and connection identity captured here, and read
   * only the host-reported fileTransfer event on that session.
   */
  sessionProviders(session: Parameters<SessionProviderSource>[0]): SessionProviderSet | null {
    try {
      const kind = (session as { kind?: unknown }).kind;
      if (kind !== undefined && kind !== null && kind !== "desktop") return null;
      if (session.state !== "live") return null;
      const mode = (session as { mode?: unknown }).mode;
      if (mode !== undefined && mode !== "desktop") return null;
      const sid = session.sid;
      if (typeof sid !== "number" || !Number.isSafeInteger(sid) || sid < 0) return null;

      // Capture the exact channel object registered for this session SID.
      let entry: { key: number; chan: Chan } | undefined;
      for (const [key, chan] of this.chans) {
        if (chan && chan.sid === sid) { entry = { key, chan }; break; }
      }
      if (!entry) return null;
      const channel = entry.chan;
      const chanKey = entry.key;
      const qualityConnection = session.qualityConnection;
      const transportEpoch = session.transportEpoch;
      // Before hello the captured identities are missing: live() would reject
      // every snapshot, leaving a permanently dead binding.
      if (typeof qualityConnection !== "number" || !Number.isSafeInteger(qualityConnection) || qualityConnection < 0) return null;
      if (typeof transportEpoch !== "number" || !Number.isSafeInteger(transportEpoch) || transportEpoch < 0) return null;
      const platform: SessionClipboardFilesNegotiation["platform"] =
        (this as { kind?: unknown }).kind === "web" ? "web" : "desktop";

      const live = (): {
        sid: number;
        qualityConnection: number;
        transportEpoch: number;
        state: { filesManager: boolean; clipboardFiles: boolean };
      } | null => {
        try {
          const currentKind = (session as { kind?: unknown }).kind;
          if (currentKind !== undefined && currentKind !== null && currentKind !== "desktop") return null;
          const currentMode = (session as { mode?: unknown }).mode;
          if (currentMode !== undefined && currentMode !== "desktop") return null;
          if (session.state !== "live" || session.closedReason != null) return null;
          if (typeof sid !== "number" || !Number.isSafeInteger(sid) || sid < 0) return null;
          if (typeof qualityConnection !== "number" || !Number.isSafeInteger(qualityConnection) || qualityConnection < 0) return null;
          if (typeof transportEpoch !== "number" || !Number.isSafeInteger(transportEpoch) || transportEpoch < 0) return null;
          if (session.sid !== sid || session.qualityConnection !== qualityConnection ||
              session.transportEpoch !== transportEpoch) return null;
          if (this.chans.get(chanKey) !== channel || channel.sid !== sid) return null;
          const state = session.fileTransfer;
          if (!state || typeof state.filesManager !== "boolean" || typeof state.clipboardFiles !== "boolean") return null;
          return { sid, qualityConnection, transportEpoch, state };
        } catch {
          return null;
        }
      };

      const uploadAuthorization: SessionFileUploadAuthority = {
        getSnapshot: (): SessionFileUploadAuthorization | undefined => {
          const current = live();
          if (!current) return undefined;
          const allowed = current.state.filesManager === true;
          return {
            session,
            channel,
            sid: current.sid,
            qualityConnection: current.qualityConnection,
            transportEpoch: current.transportEpoch,
            authorized: allowed,
            route: session.stats?.direct === true ? "direct" : "relay",
            filePolicy: allowed ? "allow" : "deny",
            directions: { upload: allowed, download: allowed },
          };
        },
        subscribe: (listener) => session.subscribe(listener),
      };

      const clipboardFilesNegotiation: SessionClipboardFilesNegotiationSource = {
        getSnapshot: (): SessionClipboardFilesNegotiation | undefined => {
          const current = live();
          if (!current) return undefined;
          return {
            session,
            channel,
            sid: current.sid,
            qualityConnection: current.qualityConnection,
            transportEpoch: current.transportEpoch,
            platform,
            negotiated: {
              independent: current.state.filesManager === true,
              clipboard: current.state.clipboardFiles === true,
            },
          };
        },
        subscribe: (listener) => session.subscribe(listener),
      };

      let watermark: SessionServicesProvider | undefined;
      try {
        watermark = createSessionWatermarkProvider(session);
      } catch {
        watermark = undefined;
      }
      let capture: ReturnType<typeof createHostCaptureServices> | undefined;
      // Bind the host-issued per-display capture approval to this exact channel
      // and session connection. The guarded lookup keeps light host fixtures
      // that only exercise file drop free of the optional capture module.
      // OCR consumes the same approved surface capability, so its opt-in build
      // also includes the capture approval source.
      const captureRequested =
        import.meta.env.RETE_REGION_CAPTURE_INCLUDED === true ||
        import.meta.env.VITE_RETE_SCREEN_OCR === "1";
      if (captureRequested && typeof createHostCaptureServices === "function") {
        try {
          capture = createHostCaptureServices({
            session,
            channelCurrent: () => {
              try {
                const currentKind = (session as { kind?: unknown }).kind;
                if (currentKind !== undefined && currentKind !== null && currentKind !== "desktop") return false;
                const currentMode = (session as { mode?: unknown }).mode;
                if (currentMode !== undefined && currentMode !== null && currentMode !== "desktop") return false;
                if (session.state !== "live" || session.closedReason != null) return false;
                if (this.chans.get(chanKey) !== channel || channel.sid !== sid) return false;
                if (session.sid !== sid || session.qualityConnection !== qualityConnection ||
                    session.transportEpoch !== transportEpoch) return false;
                return true;
              } catch {
                return false;
              }
            },
          });
        } catch { /* Capture approval is optional; file drop still works. */ }
      }
      const toolProviders: SessionServicesProvider[] = [];
      const toolDisposers: (() => void)[] = [];
      let power: RemoteSessionPowerProvider | undefined;
      let disposePower: (() => void) | undefined;
      try {
        const providers: SessionProviderSet = {
        fileDrop: createSessionFileDropBinding({
          session,
          channel,
          uploadAuthorization,
          clipboardFilesNegotiation,
        }),
        };
        {
          const powerSession = session as unknown as {
            readonly hostPower?: unknown;
            readonly acquireHostPower?: (scope: SessionPowerScope) => Promise<Readonly<{ leaseId: string }>>;
            readonly releaseHostPower?: (lease: Readonly<{ scope: SessionPowerScope; leaseId: string }>) => Promise<void>;
            readonly subscribe?: (listener: () => void) => () => void;
          };
          let powerSupported = false;
          try {
            powerSupported = typeof powerSession.acquireHostPower === "function" &&
              typeof powerSession.releaseHostPower === "function" &&
              "hostPower" in (session as object);
          } catch {
            powerSupported = false;
          }
          if (powerSupported) {
            const powerLive = (): boolean => {
              try {
                const currentKind = (session as { kind?: unknown }).kind;
                if (currentKind !== undefined && currentKind !== null && currentKind !== "desktop") return false;
                const currentMode = (session as { mode?: unknown }).mode;
                if (currentMode !== undefined && currentMode !== null && currentMode !== "desktop") return false;
                if (session.state !== "live" || session.closedReason != null) return false;
                if (typeof sid !== "number" || !Number.isSafeInteger(sid) || sid < 0) return false;
                if (typeof qualityConnection !== "number" || !Number.isSafeInteger(qualityConnection) || qualityConnection < 0) return false;
                if (typeof transportEpoch !== "number" || !Number.isSafeInteger(transportEpoch) || transportEpoch < 0) return false;
                if (session.sid !== sid || session.qualityConnection !== qualityConnection ||
                    session.transportEpoch !== transportEpoch) return false;
                if (this.chans.get(chanKey) !== channel || channel.sid !== sid) return false;
                return true;
              } catch {
                return false;
              }
            };
            const readHostPowerMember = (): unknown => {
              try {
                return powerSession.hostPower;
              } catch {
                return null;
              }
            };
            const readHostPowerRaw = (): unknown => {
              if (!powerLive()) return null;
              let member = readHostPowerMember();
              try {
                if (typeof member === "function") {
                  member = (member as () => unknown).call(session);
                } else if (member && typeof member === "object" &&
                    typeof (member as { read?: unknown }).read === "function") {
                  member = (member as { read(): unknown }).read();
                }
              } catch {
                return null;
              }
              return member;
            };
            const readHostPower = (): { state: SessionPowerAuthorityState; consent: RemotePowerConsent } | null => {
              try {
                const raw = readHostPowerRaw();
                if (!raw || typeof raw !== "object") return null;
                const record = raw as Record<string, unknown>;
                let stateValue: unknown = record;
                if (record.scope === undefined) {
                  for (const key of ["state", "authority", "status", "snapshot"] as const) {
                    const nested = record[key];
                    if (nested && typeof nested === "object") {
                      stateValue = nested;
                      break;
                    }
                  }
                }
                if (!stateValue || typeof stateValue !== "object") return null;
                const state = stateValue as Record<string, unknown>;
                const scope = readPowerScope(state.scope);
                if (!scope) return null;
                const sessionIdNow = (session as { id?: unknown }).id;
                if (typeof sessionIdNow !== "string" || scope.sessionId !== sessionIdNow ||
                    scope.connectionEpoch !== transportEpoch) return null;
                const explicitConsent = record.consent;
                if (explicitConsent === false) return null;
                if (explicitConsent && typeof explicitConsent === "object") {
                  const consentValue = explicitConsent as Record<string, unknown>;
                  const consentScope = readPowerScope(consentValue.scope);
                  if (consentValue.granted !== true || !consentScope ||
                      consentScope.ownerId !== scope.ownerId || consentScope.sessionId !== scope.sessionId ||
                      consentScope.deviceId !== scope.deviceId || consentScope.connectionEpoch !== scope.connectionEpoch) {
                    return null;
                  }
                  return {
                    state: stateValue as SessionPowerAuthorityState,
                    consent: Object.freeze({ granted: true, scope: consentScope }),
                  };
                }
                if (typeof record.granted === "boolean" && record.granted !== true) return null;
                return {
                  state: stateValue as SessionPowerAuthorityState,
                  consent: Object.freeze({ granted: true, scope }),
                };
              } catch {
                return null;
              }
            };
            const subscribeHostPower = (listener: () => void): () => void => {
              try {
                const member = readHostPowerMember();
                if (member && typeof member === "object" &&
                    typeof (member as { subscribe?: unknown }).subscribe === "function") {
                  const off = (member as { subscribe(fn: () => void): unknown }).subscribe(listener);
                  if (typeof off === "function") return off as () => void;
                } else {
                  const subscribe = (session as { subscribe?: unknown }).subscribe;
                  if (typeof subscribe === "function") {
                    const off = (subscribe as (fn: () => void) => unknown).call(session, listener);
                    if (typeof off === "function") return off as () => void;
                  }
                }
              } catch {
                // Subscription failure leaves reads live without notifications.
              }
              return () => {};
            };
            const consent: RemotePowerConsentSource = {
              read: () => readHostPower()?.consent ?? null,
              subscribe: subscribeHostPower,
            };
            const authority = {
              read: () => readHostPower()?.state ?? null,
              subscribe: subscribeHostPower,
            };
            const acquireHostPower = powerSession.acquireHostPower;
            const releaseHostPower = powerSession.releaseHostPower;
            if (typeof acquireHostPower === "function" && typeof releaseHostPower === "function") {
              const acquire = acquireHostPower as (scope: SessionPowerScope) => Promise<Readonly<{ leaseId: string }>>;
              const release = releaseHostPower as (
                lease: Readonly<{ scope: SessionPowerScope; leaseId: string }>,
              ) => Promise<void>;
              const transport = {
                acquire(scope: SessionPowerScope) {
                  if (!powerLive()) return Promise.reject(new Error("Session power is not live"));
                  try {
                    return Promise.resolve(acquire.call(session, scope));
                  } catch (error) {
                    return Promise.reject(error);
                  }
                },
                release(lease: Readonly<{ scope: SessionPowerScope; leaseId: string }>) {
                  try {
                    return Promise.resolve(release.call(session, lease));
                  } catch (error) {
                    return Promise.reject(error);
                  }
                },
              };
              let created: RemoteSessionPowerProvider | undefined;
              try {
                created = createRemotePowerProvider({
                  session: session as unknown as RemotePowerSession,
                  qualityConnection,
                  transportEpoch,
                  consent,
                  remote: authority,
                  transport,
                });
              } catch {
                created = undefined;
              }
              if (created) {
                const provider = created;
                power = provider;
                let stoppedPower = false;
                disposePower = () => {
                  if (stoppedPower) return;
                  stoppedPower = true;
                  stopRemotePower(provider);
                };
                toolProviders.push({
                  getSnapshot: (): SessionServicesSnapshot | null => {
                    try {
                      const snapshot = provider.getSnapshot();
                      return snapshot && snapshot.powerOwner !== undefined ? snapshot : null;
                    } catch {
                      return null;
                    }
                  },
                  subscribe: (listener: () => void): () => void => {
                    try {
                      return provider.subscribe(listener);
                    } catch {
                      return () => {};
                    }
                  },
                });
              }
            }
          }
        }
        if (import.meta.env.VITE_RETE_SCREEN_OCR === "1" && typeof createSessionOcrToolProvider === "function") {
        try {
          const ocr = createSessionOcrToolProvider({ session, approval: capture?.approval });
          if (ocr) {
            toolProviders.push(ocr);
            toolDisposers.push(() => ocr.dispose());
          }
        } catch { /* OCR stays unavailable when its product binding fails closed. */ }
      }
      if (import.meta.env.VITE_RETE_LOCAL_PRINT === "1" && typeof createSessionPrintToolProvider === "function") {
        try {
          const print = createSessionPrintToolProvider({ session });
          if (print) {
            toolProviders.push(print);
            toolDisposers.push(() => print.dispose());
          }
        } catch { /* Print stays unavailable when its host path fails closed. */ }
      }
      const services = combineSessionToolServices(
        combineSurfaceServices(watermark, capture?.services),
        toolProviders,
      );
      if (services) providers.services = services;
      if (capture || power || toolDisposers.length > 0) {
        providers.dispose = () => {
          for (const dispose of toolDisposers.splice(0).reverse()) {
            try {
              dispose();
            } catch {
              // Tool teardown is best effort.
            }
          }
          try {
            disposePower?.();
          } catch {
            // Power teardown is best effort.
          }
          try {
            capture?.dispose();
          } catch {
            // Capture teardown is best effort.
          }
        };
      }
        return providers;
      } catch (error) {
        // Release any tool/capture subscriptions created before the failure.
        for (const dispose of toolDisposers.splice(0).reverse()) {
          try { dispose(); } catch { /* Tool teardown is best effort. */ }
        }
        try { disposePower?.(); } catch { /* Power teardown is best effort. */ }
        try { capture?.dispose(); } catch { /* Capture teardown is best effort. */ }
        throw error;
      }
    } catch {
      return null;
    }
  }

  /** `url`：控制端服务的 WebSocket 地址（每次连接前取一次） */
  constructor(url: () => Promise<string>) {
    this.url = url;
    this.worker = new ConsoleWorker();
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.onWorker(e.data);
    void rivBackend.then((backend) => {
      if (!backend || this.disposed) return;
      try { this.post({ t: "riv", backend }); }
      catch (error) { console.warn("can't share RIV decoder with Worker", error); }
    });
    void this.open();
    this.pingTimer = setInterval(() => void this.ping(), PING_MS);
  }

  /** 不再使用的附加服务器：停止重试，释放 Worker 和它的 WebSocket。 */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.retryTimer);
    this.statusListeners.clear();
    this.onlineListeners.clear();
    this.worker.terminate();
    this.onClose();
    this.deviceWatch = undefined;
  }

  // ───────────────────────── 连接 ─────────────────────────

  private async open() {
    try {
      const url = await this.url();
      if (!this.disposed) this.post({ t: "open", url });
    } catch (e) {
      console.warn("can't get the console's address", e);
      this.reopen();
    }
  }

  private reopen() {
    if (this.disposed) return;
    const delay = Math.min(500 * 2 ** this.retries, RECONNECT_MAX_MS);
    this.retries++;
    this.retryTimer = setTimeout(() => void this.open(), delay);
  }
  private onClose() {
    this.transportEpoch++;
    this.local = [];
    this.retiredLegacyNames = undefined;
    this.connected = false;
    this.rtt = null;
    for (const r of this.reads.values()) { clearTimeout(r.timer); r.reject("closed"); }
    this.reads.clear();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(LOST); }
    this.pending.clear();
    // 服务那边的会话随这条连接一起结束了（Worker 已经扔掉了它们的通道）：告诉会话，它们会自己重试
    const chans = [...this.chans.values()];
    this.chans.clear();
    for (const c of chans) if (c.sid !== null) c.onEvent({ type: "closed", reason: LOST, retry: true });
    this.setStatus({ state: "disconnected", reason: LOST });
    this.reopen();
  }

  private whenOpen(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve) => this.openWaiters.push(resolve));
  }

  private post(m: ToWorker, transfer: Transferable[] = []) {
    this.worker.postMessage(m, transfer);
  }

  private call<T>(cmd: string, args: object = {}): Promise<T> {
    if (!this.connected) return Promise.reject(LOST);
    // A lost per-session close reply must not tear down unrelated sessions.
    const optional = cmd === "measurementFence" || cmd === "disconnect";
    if (this.pending.size >= MAX_PENDING) {
      if (optional) return Promise.reject(LOST);
      this.post({ t: "close", reason: "too many pending calls" });
      return Promise.reject(LOST);
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(LOST);
        // 回复丢了（不应该发生）：断开重来，免得那边留下没人管的会话
        if (!optional) this.post({ t: "close", reason: "command timeout" });
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.post({ t: "send", text: JSON.stringify({ id, cmd, ...args }) });
    });
  }

  /** 不要回复的命令 */
  private notify(c: Command): Promise<void> {
    if (!this.connected) return Promise.reject(LOST);
    this.post({ t: "send", text: JSON.stringify(c) });
    return Promise.resolve();
  }

  private setStatus(s: ServerState) {
    const wasConnected = this.status.state === "connected";
    this.status = s;
    if (this.deviceWatch && wasConnected !== (s.state === "connected")) this.setDeviceWatch(this.deviceWatch);
    for (const l of this.statusListeners) l(s);
  }

  measurementFence(): Promise<number> {
    return this.call<number>("measurementFence");
  }

  private async ping() {
    if (!this.connected) return;
    const t0 = performance.now();
    try {
      await this.call("ping");
    } catch {
      return;
    }
    const ms = performance.now() - t0;
    this.rtt = this.rtt === null ? ms : this.rtt * 0.7 + ms * 0.3;
  }

  // ───────────────────────── 收到的 ─────────────────────────

  private onWorker(m: FromWorker) {
    if (this.disposed) return;
    switch (m.t) {
      case "open": {
        this.connected = true;
        this.retries = 0;
        const waiters = this.openWaiters;
        this.openWaiters = [];
        for (const w of waiters) w();
        return;
      }
      case "closed":
        this.onClose();
        return;
      case "text":
        this.onText(m.text);
        return;
      case "cursor":
        this.views.get(m.id)?.cursor(m.pkt);
        return;
      case "size":
        // A size posted before the worker received the display switch may still be in transit.
        if (m.stream === 0 && m.revision !== this.primarySizeRevision.get(m.id)) return;
        this.views.get(m.id)?.size(m.stream, m.w, m.h, m.firstSeq);
        return;
      case "rivDecoders":
        this.views.get(m.id)?.rivDecoders(m.codecs);
        return;
      case "undecodable":
        this.views.get(m.id)?.undecodable(m.codec, m.rivVideo);
        return;
      case "recovered":
        this.views.get(m.id)?.recovered();
        return;
      case "screenOutput":
        this.views.get(m.id)?.screenOutput(m.generation, m.state);
        return;
      case "stats":
        this.views.get(m.id)?.stats(m.decodeMs, m.sync);
        return;
      case "fileData": {
        const r = this.reads.get(m.req);
        if (!r) return;
        this.reads.delete(m.req);
        clearTimeout(r.timer);
        if (m.err === NO_ERROR) r.resolve(m.data);
        else r.reject(FILE_ERRORS[m.err] ?? "io");
        return;
      }
    }
  }

  private onText(text: string) {
    let msg: Incoming;
    try {
      msg = JSON.parse(text) as Incoming;
    } catch {
      return;
    }
    switch (msg.type) {
      case "reply": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.err !== undefined) p.reject(msg.err);
        else p.resolve(msg.ok);
        return;
      }
      case "server":
        this.setStatus(msg.state);
        return;
      case "event":
        this.onEvent(msg.ch, msg.event);
        return;
      case "nativeVideo": {
        const view = this.chans.get(msg.ch)?.view;
        if (!view) return;
        // 如果要启用只有原生能解的格式，先按新格式发 settings，再让 Worker 请求关键帧。
        this.views.get(view.id)?.nativeVideo(msg.generation, msg.status);
        if (msg.status.state === "prepared") {
          this.post({ t: "nativePrepared", id: view.id, ch: msg.ch, generation: msg.generation });
        }
        return;
      }
      case "hostOnline":
        for (const l of this.onlineListeners) l(msg.code);
        return;
      case "devicePresence": {
        const watch = this.deviceWatch;
        if (!watch || watch.generation === undefined || msg.generation !== watch.generation
          || !Array.isArray(msg.online) || !Array.isArray(msg.offline)) return;
        const online = new Set(msg.online);
        const offline = new Set(msg.offline);
        const presence = new Map<string, boolean>();
        for (const { code } of watch.devices) {
          if (online.has(code) !== offline.has(code)) presence.set(String(code), online.has(code));
        }
        watch.update(presence);
        return;
      }
      case "fileList":
        void this.answerList(msg.req, msg.path, msg.sid, msg.offerId);
        return;
      case "fileRead":
        void this.answerRead(msg.req, msg.path, msg.offset, msg.len, msg.sid, msg.offerId);
        return;
    }
  }

  private localFor(path: string[], sid?: number, offerId?: string) {
    const name = path[0] ?? "";
    const matches = this.local.filter(o => (sid === undefined || sid === o.sid) && o.files.has(name));
    const offer = offerId === undefined ? matches[0] : matches.find(o => o.sid === sid && o.offerId === offerId);
    if (!offer || !offer.current()) throw "denied";
    if (offerId === undefined && (matches.length !== 1 || !offer.legacy || offer.files.governed ||
        this.retiredLegacyNames?.has(name))) throw "denied";
    return offer;
  }

  private async answerList(req: number, path: string[], sid?: number, offerId?: string) {
    let reply: object;
    try {
      const { files, current } = this.localFor(path, sid, offerId);
      const entries = await files.list(path, sid, current);
      if (this.localFor(path, sid, offerId).current !== current) throw "denied";
      files.checkAccess(sid, current);
      reply = { cmd: "fileListed", req, entries };
    } catch (e) {
      reply = { cmd: "fileListed", req, error: fileError(e) };
    }
    this.post({ t: "send", text: JSON.stringify(reply) });
  }

  private async answerRead(req: number, path: string[], offset: number, len: number, sid?: number, offerId?: string) {
    let data: Uint8Array = new Uint8Array(0);
    let err = NO_ERROR;
    try {
      const { files, current } = this.localFor(path, sid, offerId);
      const bytes = await files.read(path, offset, len, sid, current);
      if (this.localFor(path, sid, offerId).current !== current) throw "denied";
      files.checkAccess(sid, current);
      data = bytes;
    } catch (e) {
      err = FILE_ERRORS.indexOf(fileError(e));
    }
    const buf = new ArrayBuffer(9 + data.length);
    const dv = new DataView(buf);
    dv.setUint8(0, BINARY_FILE);
    dv.setUint32(1, req, true);
    dv.setUint32(5, err, true);
    new Uint8Array(buf, 9).set(data);
    this.post({ t: "binary", data: buf }, [buf]);
  }

  private onEvent(ch: number, ev: SessionEvent) {
    const chan = this.chans.get(ch);
    if (!chan) return;
    // 被控端测的是它到控制端服务的往返，再加上这一段
    if (ev.type === "stats" && ev.rttMs !== null && this.rtt !== null) ev = { ...ev, rttMs: ev.rttMs + this.rtt };
    if (ev.type === "closed") this.unbind(ch);
    chan.onEvent(ev);
  }

  private unbind(ch: number) {
    if (this.chans.delete(ch)) this.post({ t: "unbind", ch });
  }

  // ───────────────────────── Backend 的会话部分 ─────────────────────────

  async appInfo(): Promise<AppInfo> {
    // 刚打开时可能还没连上（或者服务暂时不在）：等连上再问
    for (;;) {
      await this.whenOpen();
      try {
        return await this.call<AppInfo>("appInfo");
      } catch (e) {
        if (e !== LOST) throw e;
      }
    }
  }

  async serverStatus(): Promise<ServerState> {
    return this.status;
  }

  onServerStatus(cb: (s: ServerState) => void): () => void {
    this.statusListeners.add(cb);
    return () => void this.statusListeners.delete(cb);
  }

  onHostOnline(cb: (code: number) => void): () => void {
    this.onlineListeners.add(cb);
    return () => void this.onlineListeners.delete(cb);
  }

  watchDevices(server: string, saved: readonly SavedDevice[], update: (presence: DevicePresence) => void) {
    const devices: DeviceWatch["devices"] = [];
    const seen = new Set<string>();
    for (const { server: address, code, resume } of saved) {
      if (!server || address !== server || !validControlCode(code) || seen.has(code)
        || !Array.isArray(resume) || resume.length !== 16
        || !resume.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) continue;
      seen.add(code);
      devices.push({ code: Number(code), resume });
      if (devices.length === 128) break;
    }
    const watch = { server, devices, update };
    this.setDeviceWatch(watch);
    return () => {
      if (this.deviceWatch === watch) this.setDeviceWatch(undefined);
    };
  }

  private nextWatchGeneration() {
    this.watchGeneration = (this.watchGeneration + 1) >>> 0;
    return this.watchGeneration;
  }

  private setDeviceWatch(watch: DeviceWatch | undefined) {
    // 中转断开时本地 WebSocket 可能仍然连着。清除 Rust 端的订阅，避免离开列表后还重发旧凭证。
    if (this.connected && this.deviceWatch?.generation !== undefined) {
      const generation = this.nextWatchGeneration();
      this.post({ t: "send", text: JSON.stringify({ cmd: "watchDevices", generation, devices: [] }) });
    }
    this.deviceWatch = watch;
    if (!watch) return;
    watch.generation = undefined;
    watch.update(new Map());
    const generation = this.nextWatchGeneration();
    if (!watch.devices.length || !this.connected || this.status.state !== "connected") return;
    // 修改主服务器时设置可能已经更新，原 WebSocket 却还没断开。用当前连接的
    // appInfo 核对目标，不能用跨连接重试的 appInfo()，也不能把旧凭证发给新中转。
    void this.call<AppInfo>("appInfo").then(({ server }) => {
      if (watch !== this.deviceWatch || generation !== this.watchGeneration || server !== watch.server) return;
      watch.generation = generation;
      this.post({ t: "send", text: JSON.stringify({ cmd: "watchDevices", generation, devices: watch.devices }) });
    }).catch(() => { /* 断开时清空，重连后再订阅 */ });
  }

  view(canvas: HTMLCanvasElement, out: ViewOutput): MediaView {
    const id = this.nextView++;
    const offscreen = canvas.transferControlToOffscreen();
    this.views.set(id, out);
    this.post({ t: "view", id, canvas: offscreen }, [offscreen]);
    return {
      id,
      setSync: (on) => this.post({ t: "sync", id, on }),
      setAudio: (port) => this.post({ t: "audio", id, port }, port ? [port] : []),
      setMic: (port) => this.post({ t: "mic", id, port }, port ? [port] : []),
      setCamera: (generation, port) => this.post({ t: "camera", id, generation, port }, port ? [port] : []),
      setScreenOutput: (generation) => this.post({ t: "screenOutput", id, generation }),
      // Worker 的 performance.now() 从它自己创建时算起：换成绝对时间交过去
      audioClock: (hostUs, localMs, appliedMs) =>
        this.post({ t: "clock", id, hostUs, at: performance.timeOrigin + localMs, appliedMs }),
      requestKeyframe: () => this.post({ t: "keyframe", id }),
      requestFrameSize: (stream, recoverFrame = true) => {
        if (stream !== 0) return this.post({ t: "frameSize", id, stream });
        const revision = (this.primarySizeRevision.get(id) ?? 0) + 1;
        this.primarySizeRevision.set(id, revision);
        this.post({ t: "frameSize", id, stream, revision, recoverFrame });
      },
      addCanvas: (stream, canvas, firstSeq) => {
        const offscreen = canvas.transferControlToOffscreen();
        this.post({ t: "canvas", id, stream, canvas: offscreen, firstSeq }, [offscreen]);
      },
      setLayout: (stream, area, enhance) => this.post({ t: "layout", id, stream, area, enhance }),
      setNativeVideo: (generation, rect, webDecoders) => this.post({ t: "nativeVideo", id, generation, rect, webDecoders }),
      dispose: () => {
        this.views.delete(id);
        this.primarySizeRevision.delete(id);
        this.post({ t: "drop", id });
      },
    };
  }

  async connect(
    code: string,
    opts: ConnectOptions,
    view: MediaView | null,
    onEvent: (ev: SessionEvent) => void,
    clipboard: boolean,
    vault = false,
  ): Promise<SessionInfo> {
    const ch = this.nextCh++;
    const chan: Chan = { sid: null, view, onEvent };
    this.chans.set(ch, chan);
    // 先告诉 Worker 这个 ch 的画面画在哪里：会话的第一批数据可能比 connect 的回复先到（终端会话没有画面）
    if (view) this.post({ t: "bind", ch, id: view.id });
    try {
      // connect 命令是控制码、ch、剪贴板开关加上 ConnectOptions 的字段（和 Android 一样）
      // Vault first pairing uses the dedicated RPC with the same arguments; the flag never enters the wire payload.
      const cmd = vault === true ? "vaultConnect" : "connect";
      const info = await this.call<SessionInfo>(cmd, { ...opts, code, ch, clipboard });
      chan.sid = info.sid;
      if (this.chans.get(ch) === chan) this.post({ t: "sid", ch, sid: info.sid });
      return info;
    } catch (e) {
      this.unbind(ch);
      throw e;
    }
  }

  // ───────────────────────── 剪贴板里的文件（见 files.ts） ─────────────────────────

  async offerFiles(sid: number, files: LocalFiles): Promise<void> {
    const channel = [...this.chans].find(([, chan]) => chan.sid === sid);
    const legacy = !files.governed && !channel;
    let valid = true;
    const current = () => valid && this.connected && !this.disposed && (legacy ||
      (!!channel && this.chans.get(channel[0]) === channel[1] && channel[1].sid === sid));
    files.bindChannel(sid, channel?.[1], current);
    const items = files.items(sid);
    const offerId = crypto.randomUUID();
    const offer = { files, sid, current, offerId, legacy, invalidate: () => { valid = false; } };
    this.local = this.local.filter(entry => {
      if (!entry.current()) return false;
      try {
        entry.files.checkAccess(entry.sid, entry.current);
        return true;
      } catch {
        return false;
      }
    });
    this.local.push(offer);
    try {
      if (files.governed) files.checkAccess(sid, current);
      await this.call<void>("offerFiles", { sid, items, offerId });
      files.checkAccess(sid, current);
      while (this.local.length > KEEP_LOCAL) {
        const retired = this.local.shift()!;
        retired.invalidate?.();
        if (retired.legacy) {
          // An ID-less request cannot distinguish a reused name after eviction.
          const names = this.retiredLegacyNames ??= new Set<string>();
          for (const item of retired.files.items()) names.add(item.path[0]);
        }
      }
    } catch (error) {
      valid = false;
      this.local = this.local.filter(entry => entry !== offer);
      throw error;
    }
  }

  async remoteList(sid: number, clip: number, path: string[], recursive: boolean): Promise<FileEntry[]> {
    const r = await this.call<{ entries: FileEntry[]; error: FileError | null }>("remoteList", {
      sid,
      clip,
      path,
      recursive,
    });
    if (r.error) throw r.error;
    return r.entries;
  }

  remoteRead(
    sid: number,
    clip: number,
    file: number,
    path: string[],
    size: number,
    mtime: number | null,
    offset: number,
    len: number,
  ): Promise<Uint8Array> {
    if (!this.connected) return Promise.reject("closed" satisfies FileError);
    const req = this.nextRead++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.reads.delete(req);
        reject("closed" satisfies FileError);
      }, READ_TIMEOUT_MS);
      this.reads.set(req, { resolve, reject, timer });
      this.post({
        t: "send",
        text: JSON.stringify({ cmd: "remoteRead", sid, clip, file, req, path, size, mtime, offset, len }),
      });
    });
  }

  remoteClose(sid: number, file: number) {
    if (this.connected) this.post({ t: "send", text: JSON.stringify({ cmd: "remoteClose", sid, file }) });
  }

  /** 对会话的操作。输入这类高频消息不等回复 */
  command(c: Command, localClosed?: () => void): Promise<void> {
    switch (c.cmd) {
      case "input":
      case "ack":
      // 终端的输入、确认、改大小也很频繁：不等回复（和输入一样按先后到达）
      case "terminalInput":
      case "terminalAck":
      case "terminalResize":
        return this.notify(c);
      case "disconnect": {
        const unbind = () => {
          for (const [ch, chan] of this.chans) if (chan.sid === c.sid) this.unbind(ch);
        };
        if (localClosed) return this.call<unknown>(c.cmd, c).then(receipt => {
          if (receipt !== "localTransportClosed") throw LOST;
          unbind();
          localClosed();
        });
        unbind();
        return this.notify(c);
      }
      default:
        return this.call<void>(c.cmd, c);
    }
  }
}
