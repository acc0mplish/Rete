import type { FileEntry } from "./api.ts";

export const RELAY_FILE_LIMIT = 50 * 1024 * 1024;
export const SYNTHETIC_FILE_LIMIT = 64 * 1024 * 1024;
export const SYNTHETIC_FILE_COUNT = 128;

export type TransferOrigin = "independent" | "clipboard";
export type TransferDirection = "upload" | "download";
export type TransferFile = Readonly<Pick<FileEntry, "size">> & {
  readonly path: readonly string[];
  readonly origin: TransferOrigin;
};

export type TransferAccess = Readonly<{
  filePolicy: "allow" | "downloadOnly" | "deny";
  negotiated: Readonly<Record<TransferOrigin, boolean>>;
  direction: TransferDirection;
  route: "direct" | "relay";
}>;

export type TransferBlock = "policy" | "unsupported" | "relayLimit" | "invalid";

export function validTransferFile(file: TransferFile): boolean {
  const encoder = new TextEncoder();
  return (file.origin === "independent" || file.origin === "clipboard")
    && Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= SYNTHETIC_FILE_LIMIT
    && file.path.length > 0 && file.path.length <= 64
    && file.path.every((part) => part.length > 0 && part.length <= 1024
      && part !== "." && part !== ".." && !/[/\\\x00-\x1f\x7f]/.test(part)
      && encoder.encode(part).byteLength <= 1024);
}

export function transferBlock(files: readonly TransferFile[], access: TransferAccess): TransferBlock | null {
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  if (files.length === 0 || files.length > SYNTHETIC_FILE_COUNT
    || bytes > SYNTHETIC_FILE_LIMIT || !files.every(validTransferFile)) return "invalid";
  if (access.filePolicy !== "allow"
    && !(access.filePolicy === "downloadOnly" && access.direction === "download")) return "policy";
  if (files.some(({ origin }) => access.negotiated[origin] !== true)) return "unsupported";
  if (access.route === "relay" && bytes > RELAY_FILE_LIMIT) return "relayLimit";
  return null;
}
