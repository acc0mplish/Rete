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

// Rows currently being offered or already acknowledged, per queue. Rows are
// tracked by identity so replacement batches are independent, and no file
// bytes are retained.
const claimedRows = new WeakMap<DropOfferQueue, WeakSet<object>>();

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

  const existing = claimedRows.get(queue);
  const claimed = existing ?? new WeakSet<object>();
  if (!existing) claimedRows.set(queue, claimed);
  // Claim synchronously before any await so a concurrent duplicate is stale.
  for (const row of rows) {
    if (claimed.has(row)) return "stale";
  }
  for (const row of rows) claimed.add(row);

  const release = () => {
    for (const row of rows) claimed.delete(row);
  };
  const failureOutcome = (): DropOfferOutcome =>
    !isStillAllowed(options) || queue.snapshot().rows !== rows ? "stale" : "failed";

  let files: Readonly<{ LocalFiles: LocalFilesFactory }>;
  try {
    files = await options.loadFiles();
  } catch {
    release();
    return "unavailable";
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) {
    release();
    return "stale";
  }

  let transfer: DataTransfer;
  try {
    transfer = options.createTransfer ? options.createTransfer() : new DataTransfer();
    for (const row of rows) {
      const bytes = queue.completed(row.id);
      if (!bytes || bytes.byteLength !== row.size) {
        release();
        return failureOutcome();
      }
      const name = safeName(row.path[0]);
      if (!name) {
        release();
        return failureOutcome();
      }
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const file = new File([buffer], name, { lastModified: 0 });
      const added = transfer.items.add(file);
      // Existing test doubles return undefined from add(); only null rejects.
      if (added === null) {
        release();
        return failureOutcome();
      }
    }
  } catch {
    release();
    return failureOutcome();
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) {
    release();
    return "stale";
  }

  let offered: unknown;
  try {
    offered = files.LocalFiles.fromDataTransfer(transfer);
  } catch {
    release();
    return failureOutcome();
  }
  if (!offered) {
    release();
    return failureOutcome();
  }
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) {
    release();
    return "stale";
  }

  let accepted: boolean;
  try {
    accepted = await session.offerFiles(offered);
  } catch {
    release();
    return failureOutcome();
  }
  if (accepted) {
    // A truthy acknowledgement is permanent for these rows, even if the
    // scope changed while the link was resolving; only the reported outcome
    // becomes stale.
    if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";
    return "sent";
  }
  release();
  if (!isStillAllowed(options) || queue.snapshot().rows !== rows) return "stale";
  return "failed";
}
