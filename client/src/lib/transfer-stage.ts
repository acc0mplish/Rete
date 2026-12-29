import { SYNTHETIC_FILE_LIMIT } from "./transfer-eligibility.ts";

export const TRANSFER_CHUNK = 256 * 1024;

export type SyntheticRead = (offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;

function readChunk(read: SyntheticRead, offset: number, length: number, signal: AbortSignal) {
  return new Promise<Uint8Array>((resolve, reject) => {
    const abort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(offset, length, signal);
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class TransferStage {
  #complete = new Map<number, Uint8Array>();
  #active = false;
  #bytes = 0;

  clearCompleted(): void {
    for (const bytes of this.#complete.values()) bytes.fill(0);
    this.#complete.clear();
    this.#bytes = 0;
  }

  has(id: number): boolean {
    return this.#complete.has(id);
  }

  completed(id: number): Uint8Array | undefined {
    return this.#complete.get(id)?.slice();
  }

  async receive(id: number, size: number, read: SyntheticRead, signal: AbortSignal,
    progress: (bytes: number) => void): Promise<void> {
    signal.throwIfAborted();
    if (this.#active || this.has(id) || !Number.isSafeInteger(size)
      || size < 0 || size > SYNTHETIC_FILE_LIMIT - this.#bytes) throw new Error("invalid stage");

    const staged = new Uint8Array(size);
    const wipe = () => { staged.fill(0); };
    this.#active = true;
    try {
      signal.addEventListener("abort", wipe, { once: true });
      for (let offset = 0; offset < size;) {
        const length = Math.min(TRANSFER_CHUNK, size - offset);
        const chunk = await readChunk(read, offset, length, signal);
        signal.throwIfAborted();
        if (!(chunk instanceof Uint8Array) || chunk.byteLength !== length) throw new Error("invalid chunk");
        staged.set(chunk, offset);
        offset += length;
        if (offset < size) progress(offset);
      }
      signal.throwIfAborted();
      this.#complete.set(id, staged);
      this.#bytes += size;
    } finally {
      signal.removeEventListener("abort", wipe);
      if (!this.has(id)) wipe();
      this.#active = false;
    }
  }
}
