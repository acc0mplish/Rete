// Text chat for the current desktop session: the controlled side invites first; the controller sends only after explicitly accepting and receiving ready.
// Kept in memory only: no settings, no logs, cleared when the connection ends.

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
  /** Sending and receiving are allowed only when the session is online, in desktop mode, the feature flag is on, and bound to the current connection. */
  allowed(): boolean;
  /** Send one frame through the current sid's sessionChat command; returns false if it could not be sent. */
  send(frame: string): boolean;
  /** Optional: return true only after the peer confirms receipt of the frame as sent; falls back to synchronous send when absent. */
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

  /** Explicitly accept the current invite; becomes active only after the controlled side sends ready. Returns true only if the frame was actually sent. */
  accept(): boolean {
    if (!this.transport.allowed()) { this.reset(); return false; }
    if (this.status !== "invited" || this.epoch === null || this.accepted) return false;
    const epoch = this.epoch;
    const frame = JSON.stringify({ kind: "accept", epoch });
    if (!this.emitFrame(frame)) return false;
    // A synchronous callback may replace the session with a new invite or reset; do not mark the new epoch as accepted.
    if (this.epoch === epoch && this.status === "invited" && !this.accepted) {
      this.accepted = true;
    }
    return true;
  }

  /** End the current chat (invited or active) and clear its history. */
  close(): void {
    if (this.status === "idle" || this.epoch === null) return;
    if (this.transport.allowed()) {
      this.emitFrame(JSON.stringify({ kind: "close", epoch: this.epoch }));
    }
    this.clear(false);
  }

  /** Send only when active, and when trimmed text is non-empty and at most 1024 UTF-8 bytes; returns true only if the frame was actually sent. */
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
    // A synchronous callback may switch epoch or reset the session; do not append the old message to the new session.
    if (this.epoch === epoch && this.status === "active") {
      this.sendSeq = seq;
      this.appendMessage(true, clean);
    }
    return true;
  }

  /**
   * Wait for the peer to confirm the frame as sent before consuming the sequence number and appending local history; do not append if confirmation fails, is rejected, or the session was replaced.
   * Reject other sends (including synchronous send) while awaiting confirmation; reset or a new invite releases the lock and invalidates late confirmations.
   * Falls back to synchronous send when transport has no sendConfirmed.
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
        // Even when falling back to synchronous send, await a microtask so a concurrent second click sees the lock.
        await Promise.resolve();
      }
    } catch {
      confirmed = false;
    } finally {
      if (this.sendLock === lock) this.sendLock = null;
    }
    if (!confirmed) return false;
    if (!this.transport.allowed()) return false;
    // A late confirmation must not be written into a session that was reset or replaced by a new invite.
    if (this.identity !== identity || this.epoch !== epoch || this.status !== "active") return false;
    this.sendSeq = seq;
    this.appendMessage(true, clean);
    return true;
  }

  /** Handle sessionChat frames from the controlled side; ignore malformed, stale, or duplicate frames. */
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

  /** Called on session disconnect, reconnect, switch to read-only, or disposal: drop current state, all history, and seen epochs. */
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
