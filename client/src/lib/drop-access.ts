import type { DropSelection } from "./drop-selection.ts";
import { transferBlock, type TransferAccess, type TransferBlock, type TransferDirection } from "./transfer-eligibility.ts";

export type DropPlatform = "web" | "desktop";

export type DropAccess = TransferAccess & Readonly<{
  enabled: boolean;
  platform: DropPlatform;
  // A fresh epoch is required for every connection, including reconnection to the same peer.
  sessionEpoch: string | null;
  directions: Readonly<Record<TransferDirection, boolean>>;
}>;

export type DropBlock = TransferBlock | "disabled" | "disconnected" | "direction" | "contextChanged" | "foreign";
export type DropAccessSource = Readonly<{
  // Publish immutable snapshots synchronously on every access transition.
  snapshot: () => DropAccess;
  subscribe: (listener: () => void) => () => void;
}>;

export function dropBlock(access: DropAccess, selection?: DropSelection): DropBlock | null {
  if (!access.enabled) return "disabled";
  if (!access.sessionEpoch) return "disconnected";
  if (access.directions[access.direction] !== true) return "direction";
  if (access.filePolicy !== "allow" &&
      !(access.filePolicy === "downloadOnly" && access.direction === "download")) return "policy";
  if (access.negotiated.independent !== true) return "unsupported";
  return selection ? transferBlock(selection.files, access) : null;
}

export function dropApprovalBlock(
  original: DropAccess, current: DropAccess, selection: DropSelection,
): DropBlock | null {
  const blocked = dropBlock(current, selection);
  if (blocked) return blocked;
  if (original.sessionEpoch !== current.sessionEpoch || original.platform !== current.platform ||
      original.direction !== current.direction || original.route !== current.route ||
      original.filePolicy !== current.filePolicy) return "contextChanged";
  return null;
}
