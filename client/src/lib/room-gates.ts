export const ROOM_GATE_KEYS = /* @__PURE__ */ Object.freeze([
  "includedInBuild", "enabled", "organizationAllows", "entitled", "supportsViewOnly",
] as const);

export type RoomGates = Readonly<Record<typeof ROOM_GATE_KEYS[number], boolean>>;

export function roomGatesAllow(gates: RoomGates): boolean {
  return ROOM_GATE_KEYS.every(key => gates?.[key] === true);
}

export type RoomScope = "view-only";
export type RoomViewer = 1 | 2 | 3;

export type RoomMembership = Readonly<{
  viewer: RoomViewer;
  generation: number;
  scope: RoomScope;
}>;

export function isRoomViewer(value: unknown): value is RoomViewer {
  return value === 1 || value === 2 || value === 3;
}
