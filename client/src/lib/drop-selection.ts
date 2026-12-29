import { RELAY_FILE_LIMIT, SYNTHETIC_FILE_COUNT, SYNTHETIC_FILE_LIMIT, type TransferFile } from "./transfer-eligibility.ts";

export type DropSelection = Readonly<{
  files: readonly TransferFile[];
  bytes: number;
  large: boolean;
}>;

const syntheticDrops = new WeakMap<DataTransfer, DropSelection | null>();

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
  if (selection) syntheticDrops.set(transfer, null);
  return selection ?? undefined;
}

export type BrowserDropSelection = Readonly<{
  selection: DropSelection;
  handles: readonly File[];
}>;

export function isSyntheticDrop(transfer: DataTransfer): boolean {
  return syntheticDrops.has(transfer);
}

export function browserDropSelection(transfer: DataTransfer, native: boolean): BrowserDropSelection | null {
  const count = transfer.files.length;
  if (!count || count > SYNTHETIC_FILE_COUNT || transfer.items.length !== count ||
      Array.from(transfer.types).some((type) => type !== "Files")) return null;

  const handles: File[] = [];
  const sizes: number[] = [];
  let bytes = 0;
  for (let index = 0; index < count; index++) {
    const file = transfer.files.item(index);
    const item = transfer.items[index];
    if (!(file instanceof File) || file.webkitRelativePath || item?.kind !== "file") return null;
    const entry = item.webkitGetAsEntry?.();
    // Generated DataTransfer items may have no filesystem entry. Native drops
    // without a file entry cannot reliably distinguish directories from files.
    if (entry ? !entry.isFile : native) return null;
    bytes += file.size;
    if (!Number.isSafeInteger(file.size) || file.size < 0 || bytes > SYNTHETIC_FILE_LIMIT) return null;
    handles.push(file);
    sizes.push(file.size);
  }
  const files = Object.freeze(sizes.map((size, index) => Object.freeze({
    origin: "independent" as const,
    path: Object.freeze([`file-${index + 1}`]),
    size,
  })));
  return Object.freeze({
    selection: Object.freeze({ files, bytes, large: bytes > RELAY_FILE_LIMIT }),
    handles: Object.freeze(handles),
  });
}
