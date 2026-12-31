// 本次桌面会话里的文字聊天：被控端先邀请，控制端明确接受、收到 ready 之后才能发消息。
// 只保存在内存里：不写设置、不记日志，连接结束就清掉。

export const LIVE_CHAT_BUILD_ENABLED = typeof import.meta.env !== "undefined" && import.meta.env.VITE_RETE_SESSION_CHAT === "1";

export type LiveChatStatus = "idle" | "invited" | "active";

export interface LiveChatMessage {
  readonly local: boolean;
  readonly text: string;
}

export interface LiveChatSnapshot {
  readonly state: LiveChatStatus;
  readonly messages: readonly LiveChatMessage[];
}

export interface LiveChatTransport {
  /** 会话在线、桌面模式、功能开关打开并绑定在当前连接上时才允许收发 */
  allowed(): boolean;
  /** 通过当前 sid 的 sessionChat 命令发出一个帧；没能发出时返回 false */
  send(frame: string): boolean;
  /** 可选：等对端确认收到原样发出的帧后才返回 true；未提供时回退到同步 send */
  sendConfirmed?(frame: string): Promise<boolean>;
}

const MAX_FRAME_BYTES = 3072;
const MAX_TEXT_BYTES = 1024;
const MAX_MESSAGES = 100;
const MAX_SEEN_EPOCHS = 64;
const EPOCH_HEX = /^[0-9a-f]{32}$/;
const EMPTY_MESSAGES: readonly LiveChatMessage[] = Object.freeze([]);

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        n += 4;
        i++;
      } else {
        n += 3;
      }
    } else {
      n += 3;
    }
  }
  return n;
}

function validEpoch(v: unknown): v is string {
  return typeof v === "string" && EPOCH_HEX.test(v);
}

function normalizedText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const text = v.trim();
  if (!text || utf8Length(text) > MAX_TEXT_BYTES) return null;
  return text;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class LiveChatState {
  private snapshot: LiveChatSnapshot = Object.freeze({ state: "idle", messages: EMPTY_MESSAGES });
  private readonly listeners = new Set<() => void>();
  private readonly transport: LiveChatTransport;
  private status: LiveChatStatus = "idle";
  private epoch: string | null = null;
  private accepted = false;
  private sendSeq = 0;
  private recvSeq = 0;
  private messages: readonly LiveChatMessage[] = EMPTY_MESSAGES;
  private readonly seenEpochs = new Set<string>();
  private sendLock: object | null = null;
  private identity = 0;

  constructor(transport: LiveChatTransport) {
    this.transport = transport;
  }

  getSnapshot = (): LiveChatSnapshot => this.snapshot;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** 明确接受当前邀请；等被控端回 ready 之后才进入 active。帧确实发出才返回 true。 */
  accept(): boolean {
    if (!this.transport.allowed()) { this.reset(); return false; }
    if (this.status !== "invited" || this.epoch === null || this.accepted) return false;
    const epoch = this.epoch;
    const frame = JSON.stringify({ kind: "accept", epoch });
    if (!this.emitFrame(frame)) return false;
    // 同步回调用新邀请/重置顶替了当前会话时，不能把新 epoch 标成已接受。
    if (this.epoch === epoch && this.status === "invited" && !this.accepted) {
      this.accepted = true;
    }
    return true;
  }

  /** 结束当前聊天（邀请中或进行中），并清掉本次历史。 */
  close(): void {
    if (this.status === "idle" || this.epoch === null) return;
    if (this.transport.allowed()) {
      this.emitFrame(JSON.stringify({ kind: "close", epoch: this.epoch }));
    }
    this.clear(false);
  }

  /** 只有 active 之后、且去掉首尾空白后非空并不超过 1024 个 UTF-8 字节时才发送；帧确实发出才返回 true。 */
  send(text: string): boolean {
    if (!this.transport.allowed()) { this.reset(); return false; }
    if (this.sendLock !== null) return false;
    if (this.status !== "active" || this.epoch === null) return false;
    const clean = normalizedText(text);
    if (clean === null) return false;
    const seq = this.sendSeq + 1;
    if (!Number.isSafeInteger(seq)) return false;
    const epoch = this.epoch;
    const frame = JSON.stringify({ kind: "text", epoch, seq, text: clean });
    if (!this.emitFrame(frame)) return false;
    // 同步回调切换 epoch 或重置会话后，不能把旧消息追加进新会话。
    if (this.epoch === epoch && this.status === "active") {
      this.sendSeq = seq;
      this.appendMessage(true, clean);
    }
    return true;
  }

  /**
   * 等对端确认原样发出的帧之后再占用序号并追加本地历史；确认失败、被拒或会话已被替换时不追加。
   * 等待确认期间拒绝其他发送（包括同步 send），重置或新邀请会释放锁并让迟到的确认失效。
   * transport 没有 sendConfirmed 时回退到同步 send。
   */
  async sendConfirmed(text: string): Promise<boolean> {
    if (!this.transport.allowed()) { this.reset(); return false; }
    if (this.sendLock !== null) return false;
    if (this.status !== "active" || this.epoch === null) return false;
    const clean = normalizedText(text);
    if (clean === null) return false;
    const seq = this.sendSeq + 1;
    if (!Number.isSafeInteger(seq)) return false;
    const epoch = this.epoch;
    const identity = this.identity;
    const frame = JSON.stringify({ kind: "text", epoch, seq, text: clean });
    if (utf8Length(frame) > MAX_FRAME_BYTES) return false;
    const lock = {};
    this.sendLock = lock;
    let confirmed = false;
    try {
      const sendConfirmed = this.transport.sendConfirmed;
      if (typeof sendConfirmed === "function") {
        confirmed = (await sendConfirmed.call(this.transport, frame)) === true;
      } else {
        confirmed = this.emitFrame(frame);
        // 回退到同步 send 时也等一个微任务，让并发的第二次点击看到锁。
        await Promise.resolve();
      }
    } catch {
      confirmed = false;
    } finally {
      if (this.sendLock === lock) this.sendLock = null;
    }
    if (!confirmed) return false;
    if (!this.transport.allowed()) return false;
    // 迟到的确认不能写进重置后或新邀请顶替的会话。
    if (this.identity !== identity || this.epoch !== epoch || this.status !== "active") return false;
    this.sendSeq = seq;
    this.appendMessage(true, clean);
    return true;
  }

  /** 处理被控端发来的 sessionChat 帧；格式不对、过期或重复的帧都忽略。 */
  receive(frame: string): void {
    if (!this.transport.allowed()) { this.reset(); return; }
    if (typeof frame !== "string" || utf8Length(frame) > MAX_FRAME_BYTES) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const kind = parsed.kind;
    if (kind === "invite") {
      const epoch = parsed.epoch;
      if (!validEpoch(epoch)) return;
      if (this.seenEpochs.has(epoch)) return;
      if (this.seenEpochs.size >= MAX_SEEN_EPOCHS) return;
      this.seenEpochs.add(epoch);
      this.startInvitation(epoch);
      return;
    }
    if (kind === "ready") {
      const epoch = parsed.epoch;
      if (!validEpoch(epoch) || epoch !== this.epoch || this.status !== "invited" || !this.accepted) return;
      this.status = "active";
      this.accepted = false;
      this.sendSeq = 0;
      this.recvSeq = 0;
      this.publish();
      return;
    }
    if (kind === "close") {
      const epoch = parsed.epoch;
      if (!validEpoch(epoch) || epoch !== this.epoch || this.status === "idle") return;
      this.clear(false);
      return;
    }
    if (kind === "text") {
      const epoch = parsed.epoch;
      if (!validEpoch(epoch) || epoch !== this.epoch || this.status !== "active") return;
      const seq = parsed.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return;
      if (this.recvSeq === 0 ? seq !== 1 : seq <= this.recvSeq) return;
      const clean = normalizedText(parsed.text);
      if (clean === null) return;
      this.recvSeq = seq;
      this.appendMessage(false, clean);
    }
  }

  /** 会话断开、重连、切换只读或销毁时调用：丢掉当前状态、全部历史和已见过的 epoch。 */
  reset(): void {
    this.clear(true);
  }

  private clear(clearSeen: boolean): void {
    const changed = this.status !== "idle" || this.messages !== EMPTY_MESSAGES;
    this.sendLock = null;
    this.identity += 1;
    this.status = "idle";
    this.epoch = null;
    this.accepted = false;
    this.sendSeq = 0;
    this.recvSeq = 0;
    this.messages = EMPTY_MESSAGES;
    if (clearSeen) this.seenEpochs.clear();
    if (changed) this.publish();
  }

  private appendMessage(local: boolean, text: string): void {
    const next = [...this.messages, Object.freeze({ local, text })];
    this.messages = Object.freeze(next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next);
    this.publish();
  }

  private startInvitation(epoch: string): void {
    this.sendLock = null;
    this.identity += 1;
    this.status = "invited";
    this.epoch = epoch;
    this.accepted = false;
    this.sendSeq = 0;
    this.recvSeq = 0;
    this.messages = EMPTY_MESSAGES;
    this.publish();
  }

  private emitFrame(frame: string): boolean {
    if (utf8Length(frame) > MAX_FRAME_BYTES) return false;
    try {
      return this.transport.send(frame);
    } catch {
      return false;
    }
  }

  private publish(): void {
    if (this.snapshot.state === this.status && this.snapshot.messages === this.messages) return;
    this.snapshot = Object.freeze({ state: this.status, messages: this.messages });
    for (const listener of [...this.listeners]) listener();
  }
}
