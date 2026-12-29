import type { DropAccess, DropAccessSource, DropBlock } from "./drop-access.ts";
import { describeFolder, folderBlock, sameFolderContext, type FolderMode } from "./transfer-folder.ts";
import { TransferQueueModel, type TransferApproval } from "./transfer-queue.ts";

function readSlice(blob: Blob, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reader.abort();
      reject(new Error("file read cancelled"));
    };
    reader.onloadend = () => signal.removeEventListener("abort", abort);
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new Error("file read failed"));
    };
    reader.onerror = reader.onabort = () => reject(new Error("file read failed"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      reader.readAsArrayBuffer(blob);
    } catch (error) {
      signal.removeEventListener("abort", abort);
      reject(error);
    }
  });
}

export function createFolderQueue(input: readonly File[], mode: FolderMode, source: DropAccessSource,
  original: DropAccess) {
  const selection = describeFolder(input, mode);
  if (selection === null) return null;
  const metadata = selection;
  let files: (File | undefined)[] = [...input];
  let disposed = false;
  let contextChanged = false;
  let grant: ReadonlySet<number> | undefined;
  let approvalSignal: AbortSignal | undefined;

  function block(live = source.snapshot()): DropBlock | null {
    if (disposed || contextChanged || !sameFolderContext(original, live)) return "contextChanged";
    return folderBlock(live, metadata);
  }

  function requireGrant(id: number, route: DropAccess["route"], signal: AbortSignal) {
    signal.throwIfAborted();
    const live = source.snapshot();
    if (!grant?.has(id) || (approvalSignal && approvalSignal !== signal) || route !== live.route || block(live)) {
      throw new Error("file grant unavailable");
    }
    approvalSignal = signal;
  }

  const model = new TransferQueueModel(selection.files, original, async (id, route, offset, length, signal) => {
    requireGrant(id, route, signal);
    const file = files[id];
    if (!file || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
      || offset < 0 || length <= 0 || length > file.size - offset) throw new Error("invalid file range");
    const chunk = await readSlice(file.slice(offset, offset + length), signal);
    try {
      requireGrant(id, route, signal);
      return chunk;
    } catch (error) {
      chunk.fill(0);
      throw error;
    }
  });

  function sync() {
    const live = source.snapshot();
    contextChanged ||= !sameFolderContext(original, live);
    const reason = block(live);
    if (reason) grant = undefined;
    if (contextChanged) files = [];
    model.setAccess(reason ? { ...live, filePolicy: "deny" } : live);
  }

  return {
    model, selection, block, sync,
    async approve(ids: readonly number[], action: TransferApproval) {
      if (model.isBusy()) return false;
      sync();
      if (block() || model.block(ids, action)) return false;
      const approved = [...ids];
      grant = new Set(approved);
      try {
        return await model.approve(approved, action);
      } finally {
        grant = undefined;
        approvalSignal = undefined;
        for (const { id, state } of model.snapshot()) {
          if (state === "complete" || state === "cancelled") files[id] = undefined;
        }
      }
    },
    dispose() {
      disposed = true;
      grant = undefined;
      files = [];
      model.cancel();
    },
  };
}

export type FolderQueue = NonNullable<ReturnType<typeof createFolderQueue>>;
