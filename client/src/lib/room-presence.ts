import { openLocalRoom } from "./room.ts";
import { createRoomCursors, displayParticipant } from "./room-cursors.ts";
import type { RoomCursor, RoomParticipant, RoomPoint } from "./room-cursors.ts";
import { createRoomDrawing } from "./room-drawing.ts";
import type { RoomAnnotation } from "./room-drawing.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import type { RoomCloseCause, RoomReader } from "./room-reader.ts";

export type RoomPresenceSnapshot = Readonly<{
  cause: RoomCloseCause | null;
  participants: readonly RoomParticipant[];
  cursors: readonly RoomCursor[];
  annotations: readonly RoomAnnotation[];
}>;

// Host-owned local controller. The underlying room owns invite scope, generations and gates.
export function openLocalRoomPresence(hostOptIn: boolean, gates: RoomGates) {
  const opened = openLocalRoom(hostOptIn, gates);
  if (!opened) return;
  const room = opened;

  const readers = new Map<RoomViewer, RoomReader>();
  const isCurrent = (author: RoomMembership) => current(author) === author;
  const cursors = createRoomCursors(isCurrent);
  const drawing = createRoomDrawing(isCurrent);
  const listeners = new Set<() => void>();
  let revision = 0;
  let disposed = false;

  function changed() {
    const version = ++revision;
    for (const listener of [...listeners]) {
      try {
        if (disposed && version !== revision) break;
        listener();
      } catch {
        // One subscriber must not block revocation notifications to others.
      }
    }
  }

  function current(claim: unknown): RoomMembership | undefined {
    for (const reader of readers.values()) {
      if (reader.membership === claim && reader.snapshot().cause === null) return reader.membership;
    }
  }

  function purge(membership: RoomMembership) {
    readers.delete(membership.viewer);
    cursors.remove(membership);
    drawing.remove(membership);
  }

  function clear() {
    if (disposed) return;
    disposed = true;
    readers.clear();
    cursors.clear();
    drawing.clear();
    changed();
  }

  function hostSnapshot(): RoomPresenceSnapshot {
    return {
      cause: room.closeCause(),
      participants: [...readers.values()].map(reader => displayParticipant(reader.membership)),
      cursors: cursors.snapshot(),
      annotations: drawing.snapshot(),
    };
  }

  return Object.freeze({
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    revision: () => revision,
    invite(viewer: RoomViewer, scope: unknown) {
      const previous = readers.get(viewer);
      const reader = room.invite(viewer, scope);
      if (!reader) return;
      if (previous) purge(previous.membership);
      readers.set(viewer, reader);
      changed();
      return reader;
    },
    remove(claim: unknown, reason: "revoked" | "disconnected"): boolean {
      const membership = current(claim);
      if (!membership || !room.remove(membership, reason)) return false;
      purge(membership);
      changed();
      return true;
    },
    publish: room.publish,
    updateGates(nextGates: RoomGates) {
      if (disposed) return;
      try {
        room.updateGates(nextGates);
      } catch {
        room.updateGates({ includedInBuild: false, enabled: false, organizationAllows: false,
          entitled: false, supportsViewOnly: false });
      }
      if (room.closeCause() !== null) clear();
    },
    close() {
      if (disposed) return;
      room.close();
      clear();
    },
    updateCursor(claim: unknown, sequence: number, point: RoomPoint): boolean {
      const membership = current(claim);
      if (!membership || !cursors.update(membership, sequence, point)) return false;
      changed();
      return true;
    },
    annotate(claim: unknown, from: RoomPoint, to: RoomPoint) {
      const membership = current(claim);
      if (membership) {
        const id = drawing.add(membership, from, to);
        if (id !== undefined) changed();
        return id;
      }
      drawing.deny();
    },
    erase(claim: unknown, id: number): boolean {
      const membership = current(claim);
      if (membership) {
        const erased = drawing.erase(membership, id);
        if (erased) changed();
        return erased;
      }
      drawing.deny();
      return false;
    },
    eraseAsHost(id: number): boolean {
      if (room.closeCause() === null) {
        const erased = drawing.erase("host", id);
        if (erased) changed();
        return erased;
      }
      drawing.deny();
      return false;
    },
    hostSnapshot,
    snapshot(claim: unknown): RoomPresenceSnapshot {
      if (current(claim)) return hostSnapshot();
      return { cause: room.closeCause() ?? "revoked", participants: [], cursors: [], annotations: [] };
    },
    audit: drawing.audit,
  });
}
