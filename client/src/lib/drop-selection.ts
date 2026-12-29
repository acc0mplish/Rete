import { RELAY_FILE_LIMIT, SYNTHETIC_FILE_COUNT, SYNTHETIC_FILE_LIMIT, type TransferFile } from "./transfer-eligibility.ts";

export type DropSelection = Readonly<{
  files: readonly TransferFile[];
  bytes: number;
  large: boolean;
}>;

const syntheticDrops = new WeakMap<DataTransfer, DropSelection>();

export function syntheticDropSelection(sizes: readonly number[]): DropSelection {
  const count = Array.isArray(sizes) ? Object.getOwnPropertyDescriptor(sizes, "length")?.value : 0;
  if (!Number.isSafeInteger(count) || count < 1 || count > SYNTHETIC_FILE_COUNT) {
    throw new Error("invalid synthetic selection");
  }
  const copy: number[] = [];
  for (let index = 0; index < count; index++) {
    const entry = Object.getOwnPropertyDescriptor(sizes, index);
    const size: unknown = entry && Object.hasOwn(entry, "value") ? entry.value : undefined;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > SYNTHETIC_FILE_LIMIT) {
      throw new Error("invalid synthetic size");
    }
    copy.push(size);
  }
  const snapshot = Object.freeze(copy);
  const bytes = snapshot.reduce((sum, size) => sum + size, 0);
  if (bytes > SYNTHETIC_FILE_LIMIT) throw new Error("invalid synthetic size");
  const files = Object.freeze(snapshot.map((size, index) => Object.freeze({
    origin: "independent" as const,
    path: Object.freeze([`sample-${index + 1}.bin`]),
    size,
  })));
  return Object.freeze({ files, bytes, large: bytes > RELAY_FILE_LIMIT });
}

export function createSyntheticDrop(sizes: readonly number[]): DataTransfer {
  const selection = syntheticDropSelection(sizes);
  const transfer = new DataTransfer();
  for (const file of selection.files) transfer.items.add(new File([], file.path[0]));
  syntheticDrops.set(transfer, selection);
  return transfer;
}

export function takeSyntheticDrop(transfer: DataTransfer): DropSelection | undefined {
  const selection = syntheticDrops.get(transfer);
  syntheticDrops.delete(transfer);
  return selection;
}
