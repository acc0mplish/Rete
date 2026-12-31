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

  constructor(transport: LiveChatTransport) {
    this.transport = transport;
  }

  getSnapshot = (): LiveChatSnapshot => this.snapshot;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** 明确接受当前邀请；等被控端回 ready 之后才进入 active。 */
  accept(): void {
    if (!this.transport.allowed()) { this.reset(); return; }
    if (this.status !== "invited" || this.epoch === null || this.accepted) return;
    const frame = JSON.stringify({ kind: "accept", epoch: this.epoch });
    if (!this.emitFrame(frame)) return;
    this.accepted = true;
  }

  /** 结束当前聊天（邀请中或进行中），并清掉本次历史。 */
  close(): void {
    if (this.status === "idle" || this.epoch === null) return;
    if (this.transport.allowed()) {
      this.emitFrame(JSON.stringify({ kind: "close", epoch: this.epoch }));
    }
    this.clear(false);
  }

  /** 只有 active 之后、且去掉首尾空白后非空并不超过 1024 个 UTF-8 字节时才发送。 */
  send(text: string): void {
    if (!this.transport.allowed()) { this.reset(); return; }
    if (this.status !== "active" || this.epoch === null) return;
    const clean = normalizedText(text);
    if (clean === null) return;
    const seq = this.sendSeq + 1;
    if (!Number.isSafeInteger(seq)) return;
    const frame = JSON.stringify({ kind: "text", epoch: this.epoch, seq, text: clean });
    if (!this.emitFrame(frame)) return;
    this.sendSeq = seq;
    this.appendMessage(true, clean);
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
