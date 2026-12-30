import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SavedDevice } from "../lib/api";
import { deviceTitle } from "../lib/devices";

type Lang = "ko" | "en";
type Folder = { id: number; name: string };
type RelayFolders = { folders: Folder[]; assign: Map<string, number>; filter: number | "all" };

// Session-only folders: module memory survives view remounts; nothing is stored or sent to the backend.
const relays = new Map<string, RelayFolders>();
let nextFolderId = 1;
function relayFolders(server: string): RelayFolders {
  let state = relays.get(server);
  if (!state) relays.set(server, (state = { folders: [], assign: new Map(), filter: "all" }));
  return state;
}
const activeFilter = (state: RelayFolders) =>
  state.filter !== "all" && state.folders.some((f) => f.id === state.filter) ? state.filter : "all";
const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

const COPY = {
  en: {
    filter: "Filter by folder", all: "All devices", manage: "Folders", title: "Folders", close: "Close", done: "Done",
    scope: "Folders and assignments last for this session only.", newFolder: "New folder", placeholder: "Folder name",
    create: "Create", list: "Folders", rename: "Rename folder", renameAction: "Rename", remove: "Delete folder",
    devices: "Assign devices", unassigned: "No folder",
  },
  ko: {
    filter: "폴더로 필터", all: "모든 기기", manage: "폴더", title: "폴더", close: "닫기", done: "완료",
    scope: "폴더와 기기 지정은 이번 세션에서만 유지됩니다.", newFolder: "새 폴더", placeholder: "폴더 이름",
    create: "만들기", list: "폴더 목록", rename: "폴더 이름 변경", renameAction: "이름 변경", remove: "폴더 삭제",
    devices: "기기 지정", unassigned: "폴더 없음",
  },
} as const;

export function useDeviceFolders(server: string) {
  const [, setTick] = useState(0);
  const sync = () => setTick((n) => n + 1);
  const state = relayFolders(server);
  const filter = activeFilter(state);
  return {
    active: filter !== "all",
    matches: (code: string) => filter === "all" || state.assign.get(code) === filter,
    forget: (code: string) => {
      if (state.assign.delete(code)) sync();
    },
    reset: () => {
      state.filter = "all";
      sync();
    },
    controls: (devices: readonly SavedDevice[], lang: Lang): ReactNode => (
      <FolderControls key={server} server={server} devices={devices} lang={lang} sync={sync} />
    ),
  };
}

function FolderControls({ server, devices, lang, sync }: {
  server: string; devices: readonly SavedDevice[]; lang: Lang; sync: () => void;
}) {
  const c = COPY[lang];
  const state = relayFolders(server);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [rename, setRename] = useState("");
  const filter = activeFilter(state);
  const selectedFolder = state.folders.find((f) => f.id === selected);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  const pick = (id: number | null) => {
    setSelected(id);
    setRename(state.folders.find((f) => f.id === id)?.name ?? "");
  };
  const create = () => {
    const name = draft.trim();
    if (!name || state.folders.some((f) => sameName(f.name, name))) return;
    const folder = { id: nextFolderId++, name };
    state.folders = [...state.folders, folder];
    state.filter = folder.id; // a new folder becomes selected
    setDraft("");
    pick(folder.id);
    sync();
  };
  const commitRename = () => {
    const name = rename.trim();
    if (!selectedFolder || !name || state.folders.some((f) => f.id !== selectedFolder.id && sameName(f.name, name))) return;
    state.folders = state.folders.map((f) => (f.id === selectedFolder.id ? { ...f, name } : f));
    setRename(name);
    sync();
  };
  const remove = () => {
    if (!selectedFolder) return;
    state.folders = state.folders.filter((f) => f.id !== selectedFolder.id);
    for (const [code, id] of state.assign) if (id === selectedFolder.id) state.assign.delete(code); // devices stay
    if (state.filter === selectedFolder.id) state.filter = "all";
    pick(null);
    sync();
  };
  const assign = (code: string, value: string) => {
    const id = Number(value);
    if (value === "" || !state.folders.some((f) => f.id === id)) state.assign.delete(code);
    else state.assign.set(code, id);
    sync();
  };
  const close = () => setOpen(false);

  return (
    <div className="device-folders">
      <select data-testid="folder-filter" aria-label={c.filter} value={filter === "all" ? "all" : String(filter)}
        onChange={(e) => {
          const value = e.currentTarget.value;
          state.filter = value === "all" ? "all" : Number(value);
          sync();
        }}>
        <option value="all">{c.all}</option>
        {state.folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
      </select>
      <button type="button" data-testid="folder-manage" onClick={() => setOpen(true)}>{c.manage}</button>
      <dialog ref={dialog} aria-label={c.title} onClose={close}
        onCancel={(e) => { e.preventDefault(); close(); }}
        onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); close(); } }}>
        <header>
          <h2>{c.title}</h2>
          <button type="button" onClick={close}>{c.close}</button>
        </header>
        <p>{c.scope}</p>
        <label>
          <span>{c.newFolder}</span>
          <input value={draft} maxLength={40} placeholder={c.placeholder} autoComplete="off" spellCheck={false}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); create(); } }} />
        </label>
        <button type="button" onClick={create} disabled={!draft.trim()}>{c.create}</button>
        <h3>{c.list}</h3>
        <div>
          {state.folders.map((f) => (
            <button key={f.id} type="button" aria-pressed={selected === f.id} onClick={() => pick(f.id)}>{f.name}</button>
          ))}
        </div>
        {selectedFolder && (
          <>
            <label>
              <span>{c.rename}</span>
              <input value={rename} maxLength={40} autoComplete="off" spellCheck={false}
                onChange={(e) => setRename(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); commitRename(); } }} />
            </label>
            <button type="button" onClick={commitRename} disabled={!rename.trim()}>{c.renameAction}</button>
            <button type="button" onClick={remove}>{c.remove}</button>
          </>
        )}
        <h3>{c.devices}</h3>
        {devices.map((device) => {
          const assigned = state.assign.get(device.code);
          const value = assigned !== undefined && state.folders.some((f) => f.id === assigned) ? String(assigned) : "";
          return (
            <label key={`${device.server}/${device.code}`}>
              <span>{deviceTitle(device)}</span>
              <select value={value} onChange={(e) => assign(device.code, e.currentTarget.value)}>
                <option value="">{c.unassigned}</option>
                {state.folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </label>
          );
        })}
        <footer>
          <button type="button" onClick={close}>{c.done}</button>
        </footer>
      </dialog>
    </div>
  );
}
