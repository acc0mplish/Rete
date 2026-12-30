import type { RoomCursor } from "./room-cursors.ts";
import type { RoomPresenceSnapshot } from "./room-presence.ts";
import type { RoomViewer } from "./room-gates.ts";

export type Ports = { cursor: MessagePort; control: MessagePort };
const used = new WeakSet<MessagePort>();

export function reservePorts({ cursor, control }: Ports) {
  if (!cursor || !control || cursor === control || used.has(cursor) || used.has(control)) return false;
  used.add(cursor);
  used.add(control);
  return true;
}

// Both directions must make progress, even on browsers without peer close events.
// A live heartbeat cannot substitute for the ACK of a stalled cursor.
export function monitorPorts(ports: Ports, waiting: () => number | null, lost: () => void, bound: () => boolean, expired: (loop: boolean) => void) {
  const endpoints = [ports.cursor, ports.control];
  const pending = new Set<MessagePort>();
  const probe = crypto.getRandomValues(new Uint32Array(4)).join("-");
  let loop = false;
  let round = 0;
  let previous: number | null = null;
  let active = true;
  function message(this: MessagePort, { data }: MessageEvent) {
    if (!active) return;
    if (data?.kind === "ping" && data.probe === probe) loop = true;
    if (data?.kind === "ping") this.postMessage({ kind: "pong", round: data.round });
    if (data?.kind === "pong" && data.round === round) pending.delete(this);
  }
  function fail() {
    if (!active) return;
    dispose();
    lost();
  }
  for (const port of endpoints) {
    port.addEventListener("close", fail);
    port.addEventListener("messageerror", fail);
    port.addEventListener("message", message);
  }
  const timer = setInterval(() => {
    if (!active) return;
    if (round >= 1 && !bound()) return expired(loop);
    const token = waiting();
    if (pending.size || (token !== null && token === previous)) return fail();
    previous = token;
    round++;
    try {
      for (const port of endpoints) {
        pending.add(port);
        port.postMessage({ kind: "ping", round, probe });
      }
    } catch {
      fail();
    }
  }, 2000);

  function dispose() {
    if (!active) return;
    active = false;
    clearInterval(timer);
    pending.clear();
    for (const port of endpoints) {
      port.removeEventListener("close", fail);
      port.removeEventListener("messageerror", fail);
      port.removeEventListener("message", message);
    }
  }
  return dispose;
}

// One posted sample per link. While awaiting its ACK, keep only the latest per author.
export function cursorLane<Outgoing, Incoming>(
  port: MessagePort, receive: (value: Incoming) => void,
  binding: string, active: () => boolean, bind?: (proof: unknown) => void,
) {
  const pending = new Map<RoomViewer, Outgoing>();
  let sent = 0;
  let inFlight = false;
  let closed = false;
  function pump() {
    const next = pending.entries().next();
    if (closed || inFlight || next.done) return;
    const [author, value] = next.value;
    pending.delete(author);
    inFlight = true;
    port.postMessage({ kind: "cursor", binding, token: ++sent, value });
  }
  port.onmessage = ({ data }) => {
    if (closed) return;
    if (data?.kind === "bind") return bind?.(data.proof);
    if (!active() || data?.binding !== binding) return;
    if (data?.kind === "ack" && inFlight && data.token === sent) {
      inFlight = false;
      pump();
    } else if (data?.kind === "cursor" && Number.isSafeInteger(data.token)) {
      try {
        receive(data.value);
      } finally {
        if (!closed) port.postMessage({ kind: "ack", binding, token: data.token });
      }
    }
  };
  return {
    waiting: () => inFlight ? sent : null,
    offer(author: RoomViewer, value: Outgoing) {
      if (closed) return;
      pending.set(author, value);
      pump();
    },
    forget(author: RoomViewer) { pending.delete(author); },
    close() { closed = true; pending.clear(); port.onmessage = null; port.close(); },
  };
}

// Each invitation has two single-use proofs. Neither slot numbers nor
// generations distinguish independent rooms. Keep the registry private.
export function invitationLink() {
  const proof = () => crypto.getRandomValues(new Uint32Array(4)).join("-");
  let expected: Record<keyof Ports, string> | undefined;
  const binding = proof();
  const queued: Array<() => void> = [];
  let latest: (() => void) | undefined;
  let active = false;
  let closed = false;
  return {
    binding,
    identify({ cursor, control }: Ports, failed: () => void) {
      expected = { cursor: proof(), control: proof() };
      try {
        cursor.postMessage({ kind: "bind", proof: expected.cursor });
        control.postMessage({ kind: "bind", proof: expected.control });
      } catch (error) {
        failed();
        throw error;
      }
    },
    verifier(start: () => boolean, reject: () => void) {
      const matched = new Set<keyof Ports>();
      let attempt: typeof expected;
      return (role: keyof Ports, value: unknown) => {
        if (closed || active) return;
        attempt ??= expected;
        if (!expected || attempt !== expected || matched.has(role) || value !== expected[role]) return reject();
        matched.add(role);
        if (matched.size !== 2 || !start() || closed) return;
        active = true;
        for (const send of queued.splice(0)) {
          if (closed) return;
          send();
        }
        if (!closed) latest?.();
        latest = undefined;
      };
    },
    // Before both proofs arrive, retain one sample and bounded FIFO control.
    send(action: () => void, cursor = false) {
      if (closed) return;
      if (active) return action();
      if (cursor) latest = action;
      else if (queued.length < 128) queued.push(action);
      else throw new Error("Room presence activation queue full");
    },
    close(permanent = true) {
      expected = undefined;
      closed = permanent;
      latest = undefined;
      queued.length = 0;
    },
  };
}

export function presencePublisher(
  control: MessagePort, binding: string,
  lane: { offer(author: RoomViewer, value: RoomCursor): void; forget(author: RoomViewer): void },
) {
  const sequences = new Map<RoomViewer, RoomCursor>();
  let controlKey: string | undefined;
  return (state: RoomPresenceSnapshot) => {
    const { participants, annotations, cursors } = state;
    // Generations and immutable annotation IDs change only on control updates.
    const key = JSON.stringify([participants.map(p => p.generation), annotations.map(a => a.id)]);
    if (key !== controlKey) {
      controlKey = key;
      control.postMessage({ kind: "state", binding });
    }
    for (const [author, sample] of sequences) {
      if (!participants.some(p => p.generation === sample.author.generation)) {
        sequences.delete(author);
        lane.forget(author);
      }
    }
    for (const sample of cursors) {
      const author = sample.author.viewer;
      if (sequences.get(author) === sample) continue;
      sequences.set(author, sample);
      lane.offer(author, sample);
    }
  };
}
