import type { BrowserFileDropQueue } from "./browser-file-drop.ts";

export type DropOfferOutcome = "sent" | "failed" | "unavailable" | "stale";

export type DropOfferQueue = Pick<BrowserFileDropQueue, "snapshot" | "completed">;

type OfferableSession = Readonly<{
  offerFiles(files: unknown): boolean | Promise<boolean>;
}>;

type LocalFilesFactory = Readonly<{
  fromDataTransfer(transfer: DataTransfer): unknown;
}>;

type OfferOptions = Readonly<{
  loadFiles: () => Promise<Readonly<{ LocalFiles: LocalFilesFactory }>>;
  // Deterministic validity probe for helper tests; the UI supplies the live
  // grant/session check here. Defaults to always allowed.
  stillAllowed?: () => boolean;
  createTransfer?: () => DataTransfer;
}>;

function safeName(value: string | undefined): string | undefined {
  return value && value !== "." && value !== ".." && !/[/\\\0]/.test(value) ? value : undefined;
}

function isStillAllowed(options: OfferOptions): boolean {
  if (!options.stillAllowed) return true;
  try {
    return options.stillAllowed() !== false;
  } catch {
    return false;
  }
}

// Offers the already approved, fully staged files through the existing file
// transfer link, only after an explicit user action. Completed buffers are
// consumed once; a changed batch or a withdrawn grant makes the operation
// stale so nothing is offered twice.
export async function offerCompletedDrop(
  queue: DropOfferQueue, session: OfferableSession, options: OfferOptions,
): Promise<DropOfferOutcome> {
  const rows = queue.snapshot().rows;
  if (!rows.length || !rows.every((row) => row.state === "complete")) return "stale";
  if (!isStillAllowed(options)) return "stale";

  let files: Readonly<{ LocalFiles: LocalFilesFactory }>;
  try {
    files = await options.loadFiles();
  } catch {
    return "unavailable";
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";

  const transfer = options.createTransfer ? options.createTransfer() : new DataTransfer();
  for (const row of rows) {
    const bytes = queue.completed(row.id);
    if (!bytes) return queue.snapshot().rows === rows ? "failed" : "stale";
    const name = safeName(row.path[0]);
    if (!name) return queue.snapshot().rows === rows ? "failed" : "stale";
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    transfer.items.add(new File([buffer], name, { lastModified: 0 }));
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";

  let offered: unknown;
  try {
    offered = files.LocalFiles.fromDataTransfer(transfer);
  } catch {
    return "failed";
  }
  if (!offered) return "failed";
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";

  let accepted: boolean;
  try {
    accepted = await session.offerFiles(offered);
  } catch {
    return !isStillAllowed(options) || queue.snapshot().rows !== rows ? "stale" : "failed";
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";
  return accepted ? "sent" : "failed";
}
