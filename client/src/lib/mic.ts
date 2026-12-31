// 本机麦克风的采集（主线程只负责打开和关掉）：getUserMedia → AudioWorklet（mic-worklet.ts：混成单声道、换成 48 kHz、
// 每 20 ms 一块）→ 经 MessageChannel 直接交给控制台的 Worker（mic-encoder.ts：编成 Opus、打包、发给控制端服务）。
//
// 被控端把这些声音放进它的虚拟麦克风 Rete Microphone，那台电脑上的程序就听得到
// （协议见 crates/rete-proto/src/session.rs 的"麦克风"）。打开浏览器的回声消除：远程的声音从这台电脑的扬声器放出来，
// 不会再被麦克风录回去。
import workletUrl from "./mic-worklet?worker&url";
import type { MicControl } from "./mic-worklet";
import { exactDeviceConstraint, stopStreamTracks, verifySelectedTrack, watchDeviceRemoval } from "./selected-media.ts";

/** 本机为什么采集不了：浏览器不支持、没允许、没有麦克风、别的原因 */
export type MicError = "unsupported" | "denied" | "noDevice" | "failed";

function errorOf(e: unknown): MicError {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "noDevice";
  return "failed";
}

export class MicCapture {
  /** 麦克风没了（拔掉了、被系统收回了）或编码器不可用：采集已经停了 */
  onEnded: ((error: MicError) => void) | null = null;

  private gen = 0;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  /** 等待中的“选中设备被移除”监听；停止或换设备时清理 */
  private unwatch: (() => void) | null = null;
  /** 当前轨道 ended 监听的清理函数；停止时移除 */
  private untrack: (() => void) | null = null;
  /** 把采集到的声音接到 Worker 上；null = 停止 */
  private readonly attach: (port: MessagePort | null) => void;

  constructor(attach: (port: MessagePort | null) => void) {
    this.attach = attach;
  }

  get running(): boolean {
    return this.node !== null;
  }

  /** 开始采集（第一次会请用户允许使用麦克风）。deviceId 为选中的具体设备；null/缺省 = 原来的默认设备。
   *  失败时抛出 MicError；中途被 stop 了就什么也不做 */
  async start(deviceId?: string | null): Promise<void> {
    if (this.running) return;
    // 没有在运行但可能有一次启动还挂在 await 上：取消旧尝试，旧尝试的 catch 不会再碰新状态
    this.stop();
    const gen = ++this.gen;
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined" || typeof AudioContext === "undefined") {
      throw "unsupported" satisfies MicError;
    }
    const selected = typeof deviceId === "string" && deviceId.length > 0 ? deviceId : null;
    const audio: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    const exact = exactDeviceConstraint(selected);
    if (exact) audio.deviceId = exact.deviceId;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      if (gen !== this.gen) return;
      throw errorOf(e);
    }
    if (gen !== this.gen) {
      stopStreamTracks(stream);
      return;
    }
    // 选中的设备必须在任何处理之前确认：缺失或不匹配就停掉整个流，绝不回退到默认设备
    if (selected !== null && !verifySelectedTrack(stream, "audio", selected)) {
      throw "noDevice" satisfies MicError;
    }
    // stream / ctx / 监听都在 await addModule 之前就归本次启动所有：pending 期间 stop() 或轨道 ended 能立即释放
    try {
      this.stream = stream;
      // 不指定采样率：有的浏览器不允许把麦克风接到采样率不一样的 AudioContext 上，换成 48 kHz 由音频线程做
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx = ctx;
      const track = stream.getAudioTracks()[0];
      if (track) {
        const onEnded = () => {
          if (gen !== this.gen) return;
          this.stop();
          this.onEnded?.("noDevice");
        };
        track.addEventListener("ended", onEnded);
        this.untrack = () => track.removeEventListener("ended", onEnded);
      }
      if (selected !== null) {
        this.unwatch = watchDeviceRemoval("audio", selected, () => {
          if (gen !== this.gen) return;
          this.stop();
          this.onEnded?.("noDevice");
        });
      }
      await ctx.audioWorklet.addModule(workletUrl);
      if (gen !== this.gen) return;
      const node = new AudioWorkletNode(ctx, "rete-mic", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      this.node = node;
      ctx.createMediaStreamSource(stream).connect(node);
      // 输出的是静音：接上扬声器只是为了让音频线程一直处理它
      node.connect(ctx.destination);
      const pipe = new MessageChannel();
      node.port.onmessage = (e) => {
        if (gen !== this.gen || e.data.type !== "unsupported") return;
        this.stop();
        this.onEnded?.("unsupported");
      };
      node.port.postMessage({ port: pipe.port2 } satisfies MicControl, [pipe.port2]);
      this.attach(pipe.port1);
      void ctx.resume().catch(() => {});
    } catch (e) {
      // 旧尝试的失败已经由 stop() 或新尝试接管，不能再清理当前资源
      if (gen !== this.gen) return;
      this.stop();
      console.warn("can't start the microphone", e);
      throw "failed" satisfies MicError;
    }
  }

  stop() {
    this.gen++;
    this.untrack?.();
    this.untrack = null;
    this.unwatch?.();
    this.unwatch = null;
    if (this.node) {
      this.attach(null);
      this.node.port.postMessage({ port: null } satisfies MicControl);
      this.node.disconnect();
      this.node = null;
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => {});
    }
    if (this.stream) {
      const stream = this.stream;
      this.stream = null;
      stopStreamTracks(stream);
    }
  }
}
