import { syntheticRoomFrame } from "./room-fanout.ts";
import type { RoomFrame } from "./room-fanout.ts";
import { isRoomViewer } from "./room-gates.ts";
import type { RoomMembership } from "./room-gates.ts";
import type { RoomCloseCause } from "./room-reader.ts";

type ScopedMessage = { membership: RoomMembership };

export type RoomDisplayRequest = ScopedMessage & (
  | { kind: "read"; after: number }
  | { kind: "disconnect" }
);

export type RoomDisplayMessage = ScopedMessage & (
  | { kind: "frame"; frame: RoomFrame }
  | { kind: "end"; reason: RoomCloseCause }
);

const END_REASONS: ReadonlySet<unknown> = new Set<RoomCloseCause>([
  "revoked", "disconnected", "replaced", "host-closed", "gate-denied",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export function isDisplayMembership(value: unknown): value is RoomMembership {
  const member = record(value);
  return !!member && isRoomViewer(member.viewer) && member.scope === "view-only" &&
    typeof member.generation === "number" && Number.isSafeInteger(member.generation) &&
    member.generation > 0;
}

function scopedMessage(value: unknown, member: RoomMembership) {
  const message = record(value);
  const scope = message?.membership;
  if (isDisplayMembership(scope) && scope.viewer === member.viewer &&
      scope.generation === member.generation) return message;
}

export function readDisplayRequest(value: unknown, member: RoomMembership, lastSent: number):
RoomDisplayRequest | undefined {
  const message = scopedMessage(value, member);
  if (message?.kind === "disconnect") return { kind: "disconnect", membership: member };
  if (message?.kind === "read" && message.after === lastSent) {
    return { kind: "read", membership: member, after: lastSent };
  }
}

export function readDisplayMessage(value: unknown, member: RoomMembership, lastDrawn: number):
RoomDisplayMessage | undefined {
  const message = scopedMessage(value, member);
  if (message?.kind === "end" && END_REASONS.has(message.reason)) {
    return { kind: "end", membership: member, reason: message.reason as RoomCloseCause };
  }
  if (message?.kind !== "frame") return;
  const frame = record(message.frame);
  const sequence = frame?.sequence;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= lastDrawn) return;
  const expected = syntheticRoomFrame(sequence);
  if (frame?.column === expected.column && frame?.row === expected.row) {
    return { kind: "frame", membership: member, frame: expected };
  }
}
