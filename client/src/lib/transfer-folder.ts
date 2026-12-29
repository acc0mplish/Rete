import { dropBlock, type DropAccess, type DropBlock } from "./drop-access.ts";
import {
  SYNTHETIC_FILE_COUNT, SYNTHETIC_FILE_LIMIT, transferBlock, validTransferFile,
  type TransferFile,
} from "./transfer-eligibility.ts";

export type FolderMode = "folder" | "files";
export type FolderSelection = Readonly<{
  files: readonly TransferFile[];
  bytes: number;
}>;

type PickedMetadata = Pick<File, "name" | "size" | "webkitRelativePath">;

function safePart(part: string): boolean {
  return !/[:*?"<>|\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(part)
    && !/^[ ]|[ .]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(part);
}

export function describeFolder(files: readonly PickedMetadata[], mode: FolderMode): FolderSelection | null {
  if (!files.length || files.length > SYNTHETIC_FILE_COUNT) return null;
  const entries: TransferFile[] = [];
  const paths = new Map<string, { path: string; leaf: boolean }>();
  let root: string | undefined;
  let bytes = 0;
  for (const file of files) {
    const path = mode === "folder" ? file.webkitRelativePath.split("/") : [file.name];
    if (mode === "folder") {
      if (path.length < 2 || path.at(-1) !== file.name || (root !== undefined && root !== path[0])) return null;
      root = path[0];
    } else if (file.webkitRelativePath) return null;

    const entry = { path: Object.freeze(path), size: file.size, origin: "independent" as const };
    if (!validTransferFile(entry) || !path.every(safePart)) return null;
    let prefix = "";
    let canonical = "";
    for (const [index, part] of path.entries()) {
      prefix += "/" + part;
      canonical += "/" + part.normalize("NFC").toLowerCase().normalize("NFC");
      const leaf = index === path.length - 1;
      const existing = paths.get(canonical);
      if (existing && (existing.leaf || leaf || existing.path !== prefix)) return null;
      paths.set(canonical, { path: prefix, leaf });
    }
    bytes += file.size;
    if (bytes > SYNTHETIC_FILE_LIMIT) return null;
    entries.push(Object.freeze(entry));
  }
  return Object.freeze({ files: Object.freeze(entries), bytes });
}

export function sameFolderContext(original: DropAccess, current: DropAccess): boolean {
  return original.sessionEpoch === current.sessionEpoch && original.platform === current.platform
    && original.direction === current.direction && original.route === current.route;
}

export function folderBlock(access: DropAccess, selection?: FolderSelection): DropBlock | null {
  if (access.platform !== "web") return "unsupported";
  if (access.direction !== "upload") return "direction";
  return dropBlock(access) ?? (selection ? transferBlock(selection.files, access) : null);
}
