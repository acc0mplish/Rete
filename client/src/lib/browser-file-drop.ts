import { dropApprovalBlock, dropBlock, type DropAccess, type DropAccessSource, type DropBlock } from "./drop-access.ts";
import { browserDropSelection, isSyntheticDrop, type DropSelection } from "./drop-selection.ts";
import { TransferQueueModel, type TransferApproval, type TransferRow } from "./transfer-queue.ts";

type Batch = {
  access: DropAccess;
  selection: DropSelection;
  handles: (File | undefined)[];
  buffers: Map<number, Uint8Array>;
  model: TransferQueueModel;
  unsubscribe: () => void;
};

type DropView = Readonly<{
  rows: readonly TransferRow[];
  bytes: number;
  large: boolean;
  busy: boolean;
  reason: DropBlock | null;
}>;

const seen = new WeakSet<DataTransfer>();

export class BrowserFileDropQueue {
  #batch?: Batch;
  #unsubscribe?: () => void;
  #listeners = new Set<() => void>();
  #view: DropView = { rows: [], bytes: 0, large: false, busy: false, reason: null };
  readonly source: DropAccessSource;

  constructor(source: DropAccessSource) {
    this.source = source;
  }

  snapshot = () => this.#view;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  connect = () => {
    if (this.#unsubscribe) throw new Error("Drop queue already connected");
    this.#unsubscribe = this.source.subscribe(() => {
      const batch = this.#batch;
      if (!batch) return;
      this.#check(batch);
    });
    return () => {
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      this.cancel();
    };
  };

  offer(transfer: DataTransfer, native: boolean): void {
    const fresh = !seen.has(transfer) && !isSyntheticDrop(transfer);
    seen.add(transfer);
    if (!this.#unsubscribe || this.#view.busy || this.#view.rows.some(({ state }) => state === "ready")) return;
    const access = this.source.snapshot();
    const blocked = dropBlock(access);
    if (blocked || !fresh) {
      this.#publish(blocked ?? "foreign");
      return;
    }

    let candidate;
    try {
      candidate = browserDropSelection(transfer, native);
    } catch {
      this.#publish("invalid");
      return;
    }
    const reason = candidate ? dropApprovalBlock(access, this.source.snapshot(), candidate.selection) : "invalid";
    if (!candidate || reason) {
      this.#publish(reason);
      return;
    }

    this.cancel();
    const { selection, handles } = candidate;
    const model: TransferQueueModel = new TransferQueueModel(selection.files, access, (id, route, offset, length, signal) =>
      this.#read(batch, id, route, offset, length, signal));
    const batch: Batch = {
      access, selection, handles: [...handles], model, buffers: new Map(),
      unsubscribe: model.subscribe(() => {
        if (!this.#check(batch)) return;
        for (const { id, state } of model.snapshot()) {
          if (state === "failed" || state === "cancelled") this.#clearBuffer(batch, id);
          if (state === "complete") batch.handles[id] = undefined;
        }
        this.#publish(null);
      }),
    };
    this.#batch = batch;
    this.#publish(null);
  }

  async approve(approval: TransferApproval): Promise<void> {
    const batch = this.#batch;
    if (!batch || batch.model.isBusy() || !this.#check(batch)) return;
    const wanted = approval === "start" ? "ready" : "failed";
    const ids = batch.model.snapshot().filter(({ state }) => state === wanted).map(({ id }) => id);
    if (!ids.length) return;
    await batch.model.approve(ids, approval);
  }

  cancel = () => this.#clear(null);

  // This in-memory sink exposes only fully staged rows, and returns a copy.
  completed(id: number): Uint8Array | undefined {
    const batch = this.#batch;
    if (!batch || !this.#check(batch) || !batch.model.hasComplete(id) ||
        batch.model.snapshot().find((row) => row.id === id)?.state !== "complete") return undefined;
    return batch.selection.files[id].size === 0 ? new Uint8Array() : batch.buffers.get(id)?.slice();
  }

  audit() {
    return this.#batch?.model.audit() ?? [];
  }

  async #read(batch: Batch, id: number, route: DropAccess["route"], offset: number, length: number,
    signal: AbortSignal): Promise<Uint8Array> {
    const file = batch.handles[id];
    const size = batch.selection.files[id]?.size;
    if (!this.#check(batch) || signal.aborted || route !== batch.access.route || !file || size === undefined || file.size !== size ||
        offset < 0 || length <= 0 || offset + length > size) throw new Error("Drop read rejected");

    const chunk = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (!this.#check(batch) || signal.aborted || batch.handles[id] !== file || file.size !== size ||
        chunk.length !== length) {
      chunk.fill(0);
      throw new Error("Drop read discarded");
    }

    let buffer = batch.buffers.get(id);
    if (!buffer) {
      buffer = new Uint8Array(size);
      batch.buffers.set(id, buffer);
    }
    buffer.set(chunk, offset);
    return chunk;
  }

  #check(batch: Batch): boolean {
    if (this.#batch !== batch) return false;
    const reason = dropApprovalBlock(batch.access, this.source.snapshot(), batch.selection);
    if (reason) this.#clear(reason);
    return !reason;
  }

  #clearBuffer(batch: Batch, id: number): void {
    batch.buffers.get(id)?.fill(0);
    batch.buffers.delete(id);
  }

  #clear(reason: DropBlock | null): void {
    const batch = this.#batch;
    this.#batch = undefined;
    if (batch) {
      batch.unsubscribe();
      batch.model.destroy();
      batch.handles.length = 0;
      for (const id of batch.buffers.keys()) this.#clearBuffer(batch, id);
    }
    this.#publish(reason);
  }

  #publish(reason: DropBlock | null): void {
    const batch = this.#batch;
    this.#view = {
      rows: batch?.model.snapshot() ?? [],
      bytes: batch?.selection.bytes ?? 0,
      large: batch?.selection.large ?? false,
      busy: batch?.model.isBusy() ?? false,
      reason,
    };
    for (const listener of this.#listeners) listener();
  }
}
