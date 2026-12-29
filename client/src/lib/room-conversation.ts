import { openLocalRoom } from "./room.ts";
import { isRoomViewer, ROOM_GATE_KEYS, roomGatesAllow } from "./room-gates.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import type { RoomReader } from "./room-reader.ts";
import { createRoomRetention } from "./room-retention.ts";
import type { SyntheticRetentionApproval } from "./room-retention.ts";
import { validTypedText } from "./text-send.ts";

export type RoomTextKind = "chat" | "memo";
export type RoomTextAudit = Readonly<{
  sequence: number;
  kind: RoomTextKind;
  viewer: RoomViewer;
  generation: number;
}>;
export type RoomText = Readonly<RoomTextAudit & { text: string }>;
export type RoomConversationSnapshot = Readonly<{
  chat: readonly RoomText[];
  memo: RoomText | null;
}>;

const CHAT_LIMIT = 50;
const AUDIT_LIMIT = 100;

function snapshotGates(input: RoomGates): RoomGates {
  return Object.fromEntries(ROOM_GATE_KEYS.map(key => {
    try {
      return [key, input?.[key] === true] as const;
    } catch {
      return [key, false] as const;
    }
  })) as RoomGates;
}

// Only the local host creates registrations. Claims must carry the exact
// membership minted by the current reader in this conversation's room.
export function openSyntheticRoomConversation(
  hostOptIn: boolean,
  gates: RoomGates,
  approval?: SyntheticRetentionApproval,
) {
  if (hostOptIn !== true) return;
  const opened = openLocalRoom(hostOptIn, snapshotGates(gates));
  if (!opened) return;
  const room = opened;

  const readers = new Map<RoomViewer, RoomReader>();
  const retention = createRoomRetention<RoomConversationSnapshot>(approval);
  const chat: RoomText[] = [];
  const audit: RoomTextAudit[] = [];
  let memo: RoomText | null = null;
  let sequence = 0;

  function current(claim: RoomMembership): RoomMembership | undefined {
    if (room.closeCause() !== null || !isRoomViewer(claim?.viewer)) return;
    const reader = readers.get(claim.viewer);
    if (reader?.membership === claim && reader.snapshot().cause === null) {
      return reader.membership;
    }
  }

  function snapshot(): RoomConversationSnapshot {
    return Object.freeze({ chat: Object.freeze([...chat]), memo });
  }

  let state = snapshot();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One subscriber must not block revocation notifications to others.
      }
    }
  }

  function finish() {
    chat.length = 0;
    memo = null;
    readers.clear();
    state = snapshot();
    notify();
  }

  return Object.freeze({
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    invite(viewer: RoomViewer) {
      const reader = room.invite(viewer, "view-only");
      if (!reader) return;
      readers.set(viewer, reader);
      notify();
      return reader.membership;
    },
    remove(claim: RoomMembership, cause: "revoked" | "disconnected") {
      if (!current(claim) || !room.remove(claim, cause)) return false;
      readers.delete(claim.viewer);
      notify();
      return true;
    },
    write(claim: RoomMembership, kind: RoomTextKind, text: string) {
      const author = current(claim);
      if (!author || (kind !== "chat" && kind !== "memo") ||
          typeof text !== "string" || !validTypedText(text) ||
          sequence === Number.MAX_SAFE_INTEGER) return false;
      const event = Object.freeze({
        sequence: ++sequence, kind, viewer: author.viewer, generation: author.generation,
      });
      const record = Object.freeze({ ...event, text });
      audit.push(event);
      if (audit.length > AUDIT_LIMIT) audit.shift();
      if (kind === "chat") {
        chat.push(record);
        if (chat.length > CHAT_LIMIT) chat.shift();
      } else {
        memo = record;
      }
      state = snapshot();
      notify();
      return true;
    },
    read(claim: RoomMembership) {
      return current(claim) ? state : undefined;
    },
    audit: () => Object.freeze([...audit]),
    updateGates(next: RoomGates) {
      const observed = snapshotGates(next);
      if (room.closeCause() !== null) {
        if (!roomGatesAllow(observed)) retention.discard();
        return;
      }
      room.updateGates(observed);
      if (room.closeCause() === null) return;
      retention.discard();
      finish();
    },
    close() {
      if (room.closeCause() !== null) return;
      room.close();
      retention.finalize(state);
      finish();
    },
    closeCause: room.closeCause,
    advanceRetentionTo: retention.advanceTo,
    readRetained: retention.read,
  });
}

export type RoomConversation = NonNullable<ReturnType<typeof openSyntheticRoomConversation>>;
export type RoomConversationAccess = Pick<RoomConversation, "read" | "write" | "subscribe">;
