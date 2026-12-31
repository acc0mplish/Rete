// Clipboard file offers carry metadata. Bytes are read on demand.

import type { FileEntry, SessionLink } from "./api";
import type { ClipboardApproval } from "./clipboard-reentry.ts";

export { FILE_ERRORS, isPasteKey } from "./file-protocol.ts";

const CHUNK = 1 << 20;
const MAX_IN_MEMORY = 1 << 30;

type Node =
  | { kind: "file"; name: string; file: File | null; entry: FileSystemFileEntry | null; size: number; mtime: number | null }
  | { kind: "dir"; name: string; entry: FileSystemDirectoryEntry; children: Map<string, Node> | null };

function validName(n: string): boolean {
  return n !== "" && n !== "." && n !== ".." && !/[/\\\0]/.test(n);
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function readDir(dir: FileSystemDirectoryEntry, check: () => void): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const out: FileSystemEntry[] = [];
  for (;;) {
    check();
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    check();
    if (batch.length === 0) return out;
    out.push(...batch);
  }
}

function entryOf(n: Node): FileEntry {
  return n.kind === "file"
    ? { path: [n.name], kind: "file", size: n.size, mtime: n.mtime }
    : { path: [n.name], kind: "dir", size: 0, mtime: null };
}

type StagedAccess = {
  sid: number;
  stillAllowed: () => boolean;
  revoked: boolean;
};

function requireStagedAccess(staged: StagedAccess) {
  if (staged.revoked) throw new DOMException("Staged drop is no longer valid", "AbortError");
  let allowed = false;
  try {
    allowed = staged.stillAllowed() === true;
  } catch {
    allowed = false;
  }
  if (!allowed) {
    staged.revoked = true;
    throw new DOMException("Staged drop approval is no longer valid", "AbortError");
  }
}

function captureRoots(dt: DataTransfer): Map<string, Node> {
  const roots = new Map<string, Node>();
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry?.isDirectory) {
      if (validName(entry.name) && !roots.has(entry.name)) {
        roots.set(entry.name, { kind: "dir", name: entry.name, entry: entry as FileSystemDirectoryEntry, children: null });
      }
      continue;
    }
    const file = item.getAsFile();
    if (file && validName(file.name) && !roots.has(file.name)) {
      roots.set(file.name, { kind: "file", name: file.name, file, entry: null, size: file.size, mtime: file.lastModified });
    }
  }
  return roots;
}

export class LocalFiles {
  private readonly roots: Map<string, Node>;
  private readonly approval?: ClipboardApproval;
  private readonly staged?: StagedAccess;
  #channel?: object;

  bindChannel(sid: number, channel: object | undefined, current: () => boolean) {
    if (this.approval) {
      this.checkAccess(sid, current);
      if (!channel || (this.#channel && this.#channel !== channel)) {
        throw new DOMException("Clipboard channel changed", "AbortError");
      }
      this.#channel ??= channel;
      return;
    }
    if (!this.staged) return;
    this.checkStaged(sid, current, false);
    if (!channel) throw new DOMException("Drop channel missing", "AbortError");
    if (this.#channel && this.#channel !== channel) {
      throw new DOMException("Drop channel changed", "AbortError");
    }
    this.#channel ??= channel;
  }

  private constructor(roots: Map<string, Node>, approval?: ClipboardApproval, staged?: StagedAccess) {
    this.approval = approval;
    this.staged = staged;
    this.roots = roots;
  }

  // DataTransfer must be consumed synchronously during paste or drop.
  static fromDataTransfer(dt: DataTransfer | null, approval?: ClipboardApproval | null): LocalFiles | null {
    if (approval === null) return null;
    approval?.check("paste-files");
    if (!dt) return null;
    const roots = captureRoots(dt);
    return roots.size > 0 ? new LocalFiles(roots, approval) : null;
  }

  // Staged drops have no clipboard approval: their lifetime is the captured
  // user-intent callback and the exact session it was started for.
  static fromStagedDrop(dt: DataTransfer, sid: number, stillAllowed: () => boolean): LocalFiles | null {
    if (typeof stillAllowed !== "function") throw new TypeError("stillAllowed must be a function");
    const staged: StagedAccess = { sid, stillAllowed, revoked: false };
    requireStagedAccess(staged);
    if (!dt) return null;
    const roots = captureRoots(dt);
    requireStagedAccess(staged);
    return roots.size > 0 ? new LocalFiles(roots, undefined, staged) : null;
  }

  // Personal captures cannot be promoted to governed offers.
  withClipboardApproval(approval: ClipboardApproval | null, sid: number): LocalFiles | null {
    if (!approval) return null;
    approval.check("paste-files", String(sid));
    if (this.approval !== approval) throw new DOMException("Clipboard approval changed", "AbortError");
    return this;
  }

  get governed() { return this.approval !== undefined || this.staged !== undefined; }

  private checkStaged(sid: number | undefined, current: (() => boolean) | undefined, requireChannel: boolean) {
    const staged = this.staged;
    if (!staged) return;
    requireStagedAccess(staged);
    if (sid !== undefined && !Object.is(sid, staged.sid)) {
      throw new DOMException("Staged drop session changed", "AbortError");
    }
    if (current) {
      let valid = false;
      try {
        valid = current() === true;
      } catch {
        valid = false;
      }
      if (!valid) {
        staged.revoked = true;
        throw new DOMException("Staged drop epoch changed", "AbortError");
      }
    }
    if (requireChannel && !this.#channel) {
      throw new DOMException("Drop channel missing", "AbortError");
    }
  }

  checkAccess(sid?: number, current?: () => boolean) {
    if (this.approval) {
      if (current && !current()) throw new DOMException("Clipboard channel expired", "AbortError");
      this.approval.check("paste-files", sid === undefined ? this.approval.sessionId : String(sid));
      return;
    }
    this.checkStaged(sid, current, true);
  }

  items(sid?: number): FileEntry[] {
    this.checkAccess(sid);
    return [...this.roots.values()].map(entryOf);
  }

  // Keep revoked names indexed so lookup cannot fall back to an older offer.
  has(name: string): boolean {
    return this.roots.has(name);
  }

  private async node(path: string[], check: () => void): Promise<Node | null> {
    let n = this.roots.get(path[0] ?? "") ?? null;
    for (const part of path.slice(1)) {
      if (!n || n.kind !== "dir") return null;
      n = (await this.children(n, check)).get(part) ?? null;
    }
    return n;
  }

  private async children(dir: Extract<Node, { kind: "dir" }>, check: () => void): Promise<Map<string, Node>> {
    check();
    if (dir.children) return dir.children;
    const map = new Map<string, Node>();
    for (const e of await readDir(dir.entry, check)) {
      check();
      if (!validName(e.name)) continue;
      if (e.isDirectory) {
        map.set(e.name, { kind: "dir", name: e.name, entry: e as FileSystemDirectoryEntry, children: null });
      } else if (e.isFile) {
        const file = await fileOf(e as FileSystemFileEntry).catch(() => null);
        check();
        if (file) map.set(e.name, { kind: "file", name: e.name, file, entry: e as FileSystemFileEntry, size: file.size, mtime: file.lastModified });
      }
    }
    dir.children = map;
    return map;
  }

  async list(path: string[], sid?: number, current?: () => boolean): Promise<FileEntry[]> {
    const check = () => this.checkAccess(sid, current);
    check();
    const n = await this.node(path, check);
    check();
    if (!n || n.kind !== "dir") throw "notFound";
    const children = await this.children(n, check);
    check();
    return [...children.values()].map(entryOf).sort((a, b) => (a.path[0] < b.path[0] ? -1 : 1));
  }

  async read(path: string[], offset: number, len: number, sid?: number, current?: () => boolean): Promise<Uint8Array> {
    const check = () => this.checkAccess(sid, current);
    check();
    const n = await this.node(path, check);
    check();
    if (!n || n.kind !== "file") throw "notFound";
    const file = n.file ?? (n.entry ? await fileOf(n.entry) : null);
    check();
    if (!file) throw "notFound";
    if (file.size !== n.size) throw "changed";
    const bytes = await file.slice(offset, offset + len).arrayBuffer();
    check();
    return new Uint8Array(bytes);
  }
}

interface Wanted {
  path: string[];
  kind: "file" | "dir";
  size: number;
  mtime: number | null;
}

let nextFile = 1;

async function plan(api: Pick<SessionLink, "remoteList">, sid: number, clip: number, items: FileEntry[], check: () => void): Promise<Wanted[]> {
  const out: Wanted[] = [];
  for (const item of items) {
    if (item.kind === "file") out.push({ path: item.path, kind: "file", size: item.size, mtime: item.mtime });
    if (item.kind !== "dir") continue;
    out.push({ path: item.path, kind: "dir", size: 0, mtime: null });
    check();
    const entries = await api.remoteList(sid, clip, item.path, true);
    check();
    for (const e of entries) {
      if (e.kind !== "file" && e.kind !== "dir") continue;
      out.push({ path: [...item.path, ...e.path], kind: e.kind, size: e.size, mtime: e.mtime });
    }
  }
  return out;
}

async function fetchFile(
  api: Pick<SessionLink, "remoteList" | "remoteRead" | "remoteClose">,
  sid: number,
  clip: number,
  w: Wanted,
  sink: (chunk: Uint8Array) => Promise<void>,
  progress: (n: number) => void,
  check: () => void,
) {
  const file = nextFile++;
  try {
    let offset = 0;
    while (offset < w.size) {
      check();
      const chunk = await api.remoteRead(sid, clip, file, w.path, w.size, w.mtime, offset, Math.min(CHUNK, w.size - offset));
      check();
      if (chunk.length === 0) throw "io";
      await sink(chunk);
      check();
      offset += chunk.length;
      progress(chunk.length);
    }
  } finally {
    api.remoteClose(sid, file);
  }
}

type Picker = {
  showDirectoryPicker?: (o?: { mode?: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
  showSaveFilePicker?: (o?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
};

type DownloadLink = Pick<SessionLink, "remoteList" | "remoteRead" | "remoteClose">;
type DownloadOffer = { readonly link: DownloadLink; sid: number; clip: number; approval: ClipboardApproval; entries: FileEntry[] };
const offers = new WeakMap<FileEntry[], DownloadOffer>();
const issued = new WeakSet<FileEntry>();
// Each directly dispatched entry belongs to one connection for its lifetime.
const dispatched = new WeakMap<FileEntry, { link: DownloadLink; clips: Map<number, ClipboardApproval> }>();

function copyEntries(items: FileEntry[]) {
  return items.map(({ path, kind, size, mtime }) => ({ path: [...path], kind, size, mtime }));
}

// Bind at receipt, before the user can defer a save. Keep the paths private.
export function captureDownloadOffer(api: DownloadLink, sid: number, clip: number, items: FileEntry[], approval: ClipboardApproval | null) {
  if (!api || !approval || offers.has(items) || items.some(item => issued.has(item) || dispatched.has(item))) return false;
  try {
    approval.check("download-files", String(sid));
    const entries = copyEntries(items);
    for (const item of items) issued.add(item);
    offers.set(items, { link: api, sid, clip, approval, entries });
    return true;
  } catch {
    return false;
  }
}

// Managed callers pass the approval captured with the offer. null means denied.
export async function download(
  api: Pick<SessionLink, "remoteList" | "remoteRead" | "remoteClose">,
  sid: number,
  clip: number,
  items: FileEntry[],
  progress: (done: number, total: number) => void,
  approval?: ClipboardApproval | null,
): Promise<boolean> {
  // Legacy managed callers supply a fresh array at dispatch.
  if (approval && !offers.has(items) && !items.some(item => issued.has(item))) {
    let entries: FileEntry[];
    try {
      approval.check("download-files", String(sid));
      entries = copyEntries(items);
      approval.check("download-files", String(sid));
    } catch {
      return false;
    }
    for (const item of items) {
      const prior = dispatched.get(item);
      if (prior && prior.link !== api) return false;
      const grant = prior?.clips.get(clip);
      if (grant && grant !== approval) return false;
    }
    for (const item of items) {
      const clips = dispatched.get(item)?.clips ?? new Map<number, ClipboardApproval>();
      clips.set(clip, approval);
      dispatched.set(item, { link: api, clips });
    }
    offers.set(items, { link: api, sid, clip, approval, entries });
  }
  const offer = offers.get(items);
  if (offer) {
    if (offer.approval !== approval || offer.sid !== sid || offer.clip !== clip) return false;
    if (offer.link !== api) return false;
  } else if (approval !== undefined || items.some(item => issued.has(item) || dispatched.has(item))) return false;
  const check = () => approval?.check("download-files", String(sid));
  try {
    check();
    return await downloadApproved(api, sid, clip, offer?.entries ?? items, progress, check);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return false;
    throw e;
  }
}

async function downloadApproved(
  api: Pick<SessionLink, "remoteList" | "remoteRead" | "remoteClose">,
  sid: number,
  clip: number,
  items: FileEntry[],
  progress: (done: number, total: number) => void,
  check: () => void,
): Promise<boolean> {
  const wanted = await plan(api, sid, clip, items, check);
  check();
  const total = wanted.reduce((n, w) => n + w.size, 0);
  let done = 0;
  const step = (n: number) => progress((done += n), total);
  progress(0, total);
  check();
  const picker = window as unknown as Picker;
  const single = wanted.length === 1 && wanted[0].kind === "file" ? wanted[0] : null;
  async function write(handle: FileSystemFileHandle, want: Wanted) {
    check();
    const stream = await handle.createWritable();
    try {
      check();
      await fetchFile(api, sid, clip, want, (bytes) => stream.write(bytes as unknown as BufferSource), step, check);
      check();
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  }

  if (single && picker.showSaveFilePicker) {
    const handle = await picker.showSaveFilePicker({ suggestedName: single.path[single.path.length - 1] });
    await write(handle, single);
    return true;
  }
  if (!single && picker.showDirectoryPicker) {
    const root = await picker.showDirectoryPicker({ mode: "readwrite" });
    for (const want of wanted) {
      let dir = root;
      for (const part of want.path.slice(0, -1)) {
        check();
        dir = await dir.getDirectoryHandle(part, { create: true });
      }
      check();
      const name = want.path[want.path.length - 1];
      if (want.kind === "dir") {
        await dir.getDirectoryHandle(name, { create: true });
      } else {
        const handle = await dir.getFileHandle(name, { create: true });
        await write(handle, want);
      }
    }
    check();
    return true;
  }
  if (total > MAX_IN_MEMORY) throw "tooLarge";
  if (single) {
    const parts: Uint8Array[] = [];
    await fetchFile(api, sid, clip, single, async (c) => void parts.push(c), step, check);
    check();
    save(new Blob(parts as BlobPart[]), single.path[single.path.length - 1]);
    return true;
  }
  const zip = new ZipWriter();
  for (const want of wanted) {
    const name = want.path.join("/");
    if (want.kind === "dir") {
      zip.dir(name);
      continue;
    }
    const parts: Uint8Array[] = [];
    await fetchFile(api, sid, clip, want, async (c) => void parts.push(c), step, check);
    check();
    zip.file(name, parts, want.mtime);
  }
  const first = items[0]?.path[0] ?? "files";
  check();
  save(zip.finish(), `${items.length === 1 ? first : "rete-files"}.zip`);
  return true;
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(ms: number | null): [number, number] {
  const d = new Date(ms ?? Date.now());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

export class ZipWriter {
  private parts: BlobPart[] = [];
  private central: Uint8Array[] = [];
  private offset = 0;
  private count = 0;

  dir(name: string) {
    this.entry(`${name}/`, [], null, 0x10);
  }

  file(name: string, data: Uint8Array[], mtime: number | null) {
    this.entry(name, data, mtime, 0);
  }

  private entry(name: string, data: Uint8Array[], mtime: number | null, attrs: number) {
    const nameBytes = new TextEncoder().encode(name);
    const size = data.reduce((n, p) => n + p.length, 0);
    const crc = crc32(data);
    const [time, date] = dosTime(mtime);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    // Bit 11 marks UTF-8 filenames.
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    this.parts.push(local.buffer, nameBytes as BlobPart, ...(data as BlobPart[]));
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(38, attrs, true);
    cd.setUint32(42, this.offset, true);
    this.central.push(new Uint8Array(cd.buffer), nameBytes);
    this.offset += 30 + nameBytes.length + size;
    this.count++;
  }

  finish(): Blob {
    const cdSize = this.central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.count, true);
    end.setUint16(10, this.count, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, this.offset, true);
    return new Blob([...this.parts, ...(this.central as BlobPart[]), end.buffer], { type: "application/zip" });
  }
}
