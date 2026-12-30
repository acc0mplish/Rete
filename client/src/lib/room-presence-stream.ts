import { normalizeRoomPoint, type RoomCursor, type RoomPoint } from "./room-cursors.ts";
import type { RoomGates, RoomViewer } from "./room-gates.ts";
import { openLocalRoomPresence, type RoomPresenceSnapshot } from "./room-presence.ts";
import { cursorLane, invitationLink, monitorPorts, presencePublisher, reservePorts, type Ports } from "./room-presence-ports.ts";
import type { RoomCloseCause, RoomReader } from "./room-reader.ts";
type CursorInput = { sequence: number; position: RoomPoint };
// Only the exact local invitation can resolve a queued notification.
const links = new WeakMap<RoomReader, ReturnType<typeof invitationLink>>();
const live = new WeakMap<RoomReader, () => RoomPresenceSnapshot>();
const retire = new WeakMap<RoomReader, () => void>();
const retired = new WeakSet<RoomReader>();
const recipients = new WeakMap<RoomReader, (cause: RoomCloseCause) => void>();
const empty = (cause: RoomCloseCause | null): RoomPresenceSnapshot =>
  ({ cause, participants: [], annotations: [], cursors: [] });
export function openLocalRoomPresenceStream(hostOptIn: boolean, gates: RoomGates) {
  const opened = openLocalRoomPresence(hostOptIn, gates);
  if (!opened) return;
  const room = opened;
  const issued = new WeakSet<RoomReader>();
  const attached = new Set<RoomReader["membership"]>();
  return Object.freeze({
    ...room,
    invite(viewer: RoomViewer, scope: unknown) {
      const reader = room.invite(viewer, scope);
      if (reader && room.snapshot(reader.membership).cause === null) {
        issued.add(reader);
        links.set(reader, invitationLink());
        retire.set(reader, () => room.remove(reader.membership, "disconnected"));
      }
      return reader;
    },
    attach(reader: RoomReader, { cursor, control }: Ports): boolean {
      const member = reader.membership;
      if (retired.has(reader) || !issued.has(reader) ||
          attached.has(member) || room.snapshot(member).cause !== null ||
          !reservePorts({ cursor, control })) return false;
      attached.add(member);
      const link = links.get(reader)!;
      const active = () => live.has(reader) && reader.snapshot().cause === null;
      const bind = link.verifier(() => {
        if (room.snapshot(member).cause !== null) return false;
        live.set(reader, () => room.snapshot(member));
        sync();
        return true;
      }, detach);
      const lane = cursorLane<RoomCursor, CursorInput>(cursor, value => {
        if (value) room.updateCursor(member, value.sequence, value.position);
      }, link.binding, active, proof => bind("cursor", proof));
      const remove = () => room.remove(member, "disconnected");
      const dispose = monitorPorts({ cursor, control }, lane.waiting, () => active() ? remove() : detach(), active, remove);
      const publish = presencePublisher(control, link.binding, lane);
      const unsubscribe = room.subscribe(sync);
      function detach() {
        unsubscribe();
        attached.delete(member);
        dispose();
        control.onmessage = null;
        control.close();
        lane.close();
      }
      function sync() {
        const state = room.snapshot(member);
        if (state.cause !== null) {
          issued.delete(reader);
          const cause = reader.snapshot().cause ?? state.cause;
          const bound = live.delete(reader);
          link.close();
          links.delete(reader);
          retire.delete(reader);
          try { if (bound) control.postMessage({ kind: "closed", cause }); } catch { /* Peer gone. */ }
          retired.add(reader);
          detach();
          recipients.get(reader)?.(cause);
          return;
        }
        if (active()) publish(state);
      }
      control.onmessage = ({ data }) => {
        if (data?.kind === "bind") return bind("control", data.proof);
        if (!active() || data?.binding !== link.binding) return;
        if (data?.kind === "withdraw") room.remove(member, "disconnected");
        if (data?.kind === "annotate") room.annotate(member, data.from, data.to);
        if (data?.kind === "erase") room.erase(member, data.id);
      };
      sync();
      return true;
    },
  });
}
// The viewer sends coordinates and annotation actions. Its port carries no identity claim.
export function openRoomPresenceViewer({ cursor, control }: Ports, reader: RoomReader) {
  const link = links.get(reader);
  if (!link || retired.has(reader) || recipients.has(reader) || reader.snapshot().cause !== null) {
    throw new Error("Room presence reader already used or invalid");
  }
  const { binding, send, close } = link;
  if (!reservePorts({ cursor, control })) throw new Error("Room presence ports already used");
  recipients.set(reader, finish);
  let stopped: RoomCloseCause | null = null;
  let revision = 0;
  let sequence = 0;
  const cursors = new Map<RoomViewer, RoomCursor>();
  const listeners = new Set<() => void>();
  const isCurrent = (sample: RoomCursor, current: RoomPresenceSnapshot) => current.participants.some(p =>
    p.viewer === sample.author.viewer && p.generation === sample.author.generation);
  function available() {
    if (stopped) return;
    const current = live.get(reader)?.();
    const cause = reader.snapshot().cause ?? current?.cause;
    if (cause) {
      finish(cause);
      return;
    }
    return current;
  }
  function changed() {
    const version = ++revision;
    for (const listener of [...listeners]) {
      if (stopped && revision !== version) break;
      try { listener(); } catch { /* Isolate observers during delivery and revocation. */ }
    }
  }
  const lane = cursorLane<CursorInput, RoomCursor>(cursor, value => {
    const current = available();
    if (current && value?.author && isCurrent(value, current)) {
      cursors.set(value.author.viewer, value);
      changed();
    }
  }, binding, () => !!available());
  const lost = () => finish("disconnected");
  const dispose = monitorPorts({ cursor, control }, lane.waiting, lost, () => live.has(reader), loop => {
    if (loop) retire.get(reader)?.();
    lost();
  });
  function finish(cause: RoomCloseCause, withdraw = false) {
    if (stopped) return;
    const bound = live.has(reader);
    stopped = cause;
    recipients.delete(reader);
    if (bound) {
      close();
      retired.add(reader);
      links.delete(reader);
      retire.get(reader)?.();
      retire.delete(reader);
      live.delete(reader);
    } else if (links.get(reader) === link) close(false);
    cursors.clear();
    dispose();
    if (withdraw && bound) {
      try { control.postMessage({ kind: "withdraw", binding }); } catch { /* Already retired locally. */ }
    }
    lane.close();
    control.onmessage = null;
    control.close();
    changed();
    listeners.clear();
  }
  control.onmessage = ({ data }) => {
    if (stopped || data?.kind !== "state" || data.binding !== binding) return;
    const current = available();
    if (!current) return;
    for (const [author, sample] of cursors) {
      if (!isCurrent(sample, current)) cursors.delete(author);
    }
    changed();
  };
  link.identify({ cursor, control }, () => finish("disconnected"));
  return Object.freeze({
    subscribe(listener: () => void) {
      if (!stopped) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    revision: () => revision,
    snapshot(): RoomPresenceSnapshot {
      const current = available();
      if (!current) return empty(stopped);
      return { ...current, cursors: [...cursors.values()].filter(sample => isCurrent(sample, current)) };
    },
    updateCursor(point: RoomPoint) {
      const position = normalizeRoomPoint(point);
      if (stopped || !position || sequence === Number.MAX_SAFE_INTEGER) return;
      const sample = { sequence: ++sequence, position };
      send(() => { if (available()) lane.offer(1, sample); }, true);
    },
    annotate(from: RoomPoint, to: RoomPoint) {
      if (!stopped) send(() => { if (available()) control.postMessage({ kind: "annotate", binding, from, to }); });
    },
    erase(id: number) {
      if (!stopped) send(() => { if (available()) control.postMessage({ kind: "erase", binding, id }); });
    },
    withdraw() {
      if (stopped) return;
      finish("disconnected", true);
    },
  });
}
