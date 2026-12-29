import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactNode } from "react";
import type { DropAccess, DropAccessSource, DropBlock } from "../lib/drop-access";
import type { Lang } from "../lib/i18n";
import { SYNTHETIC_FILE_COUNT } from "../lib/transfer-eligibility";
import { folderBlock, sameFolderContext, type FolderMode } from "../lib/transfer-folder";
import { createFolderQueue, type FolderQueue } from "../lib/transfer-folder-reader";
import styles from "./transferFolderPicker.css?inline";

const copy = {
  en: {
    title: "Browser file selection", folder: "Choose folder", files: "Choose files", clear: "Clear selection",
    upload: "Upload · local preparation", count: "Files", disabled: "File selection is off.",
    disconnected: "Connect a session to select files.", direction: "File selection requires upload access.",
    policy: "File policy blocks this upload.", unsupported: "Browser file transfer was not negotiated.",
    relayLimit: "Selection exceeds the 50 MiB relay limit.", invalid: "Invalid or incomplete file selection.",
    contextChanged: "Transfer context changed. Select files again.", foreign: "Invalid file source.",
  },
  ko: {
    title: "브라우저 파일 선택", folder: "폴더 고르기", files: "파일 고르기", clear: "선택 지우기",
    upload: "보내기 · 로컬 준비", count: "파일 수", disabled: "파일 선택이 꺼져 있습니다.",
    disconnected: "파일을 선택하려면 세션을 연결하세요.", direction: "파일 선택에는 보내기 권한이 필요합니다.",
    policy: "파일 정책이 보내기를 차단합니다.", unsupported: "연결에서 브라우저 파일 전송을 지원하지 않습니다.",
    relayLimit: "선택한 파일이 중계 한도 50 MiB를 초과합니다.", invalid: "파일 선택이 올바르지 않거나 불완전합니다.",
    contextChanged: "전송 조건이 바뀌었습니다. 파일을 다시 선택하세요.", foreign: "올바르지 않은 파일 소스입니다.",
  },
} as const;

export function TransferFolderPicker({ source, lang, renderQueue }: {
  source: DropAccessSource;
  lang: Lang;
  renderQueue: (batch: FolderQueue) => ReactNode;
}) {
  const words = copy[lang];
  const access = useSyncExternalStore(source.subscribe, source.snapshot);
  const current = useRef<FolderQueue>(undefined);
  const pending = useRef<{ mode: FolderMode; access: DropAccess }>(undefined);
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const [batch, setBatch] = useState<FolderQueue>();
  const [notice, setNotice] = useState<DropBlock | null>(null);

  useLayoutEffect(() => {
    setBatch(undefined);
    setNotice(null);
    const unsubscribe = source.subscribe(() => {
      const live = source.snapshot();
      const opening = pending.current;
      if (opening && (!sameFolderContext(opening.access, live) || folderBlock(live))) {
        pending.current = undefined;
        setNotice("contextChanged");
      }
      current.current?.sync();
    });
    return () => {
      unsubscribe();
      pending.current = undefined;
      current.current?.dispose();
      current.current = undefined;
    };
  }, [source]);

  function clear() {
    pending.current = undefined;
    current.current?.dispose();
    current.current = undefined;
    setBatch(undefined);
    setNotice(null);
  }

  function open(mode: FolderMode) {
    const live = source.snapshot();
    if (folderBlock(live) || current.current?.model.isBusy()) return;
    pending.current = { mode, access: live };
    setNotice(null);
    (mode === "folder" ? folder : files).current?.click();
  }

  function pick(event: ChangeEvent<HTMLInputElement>, mode: FolderMode) {
    const chosen = event.currentTarget.files;
    const input = chosen && chosen.length <= SYNTHETIC_FILE_COUNT ? Array.from(chosen) : null;
    event.currentTarget.value = "";
    const opening = pending.current;
    pending.current = undefined;
    const live = source.snapshot();
    if (!opening || opening.mode !== mode || !sameFolderContext(opening.access, live)
      || folderBlock(live) || current.current?.model.isBusy()) return;
    if (input?.length === 0) return;
    clear();
    const next = input && createFolderQueue(input, mode, source, opening.access);
    if (!next) {
      setNotice("invalid");
      return;
    }
    next.sync();
    current.current = next;
    setBatch(next);
  }

  const active = batch === current.current ? batch : undefined;
  const rows = useSyncExternalStore(active?.model.subscribe ?? subscribeEmpty, active?.model.snapshot ?? emptyRows);
  const blocked = folderBlock(access);
  const reason = blocked ?? active?.block(access) ?? notice;
  const busy = rows.some(({ state }) => state === "pending" || state === "receiving");
  return <section className="transfer-queue transfer-folder-picker" aria-label={words.title}
    lang={lang} data-testid="transfer-folder-picker">
    <style>{styles}</style>
    <h2>{words.title}</h2>
    <p>{words.upload}</p>
    <div className="transfer-queue__actions">
      <button type="button" data-testid="pick-folder" disabled={!!blocked || busy}
        onClick={(event) => { if (event.nativeEvent.isTrusted) open("folder"); }}>{words.folder}</button>
      <button type="button" data-testid="pick-files" disabled={!!blocked || busy}
        onClick={(event) => { if (event.nativeEvent.isTrusted) open("files"); }}>{words.files}</button>
      {active && <button type="button" data-testid="clear-selection" onClick={clear}>{words.clear}</button>}
    </div>
    <input hidden type="file" multiple data-testid="folder-input" ref={(input) => {
      folder.current = input;
      input?.setAttribute("webkitdirectory", "");
    }} onChange={(event) => pick(event, "folder")} />
    <input hidden type="file" multiple data-testid="files-input" ref={files}
      onChange={(event) => pick(event, "files")} />
    {reason && <p role="status" data-testid="folder-status" data-reason={reason}>{words[reason]}</p>}
    {active && <>
      <p data-testid="folder-total">{words.count} {rows.length} · {active.selection.bytes.toLocaleString(lang)} B</p>
      {renderQueue(active)}
    </>}
  </section>;
}

const subscribeEmpty = () => () => {};
const empty: ReturnType<FolderQueue["model"]["snapshot"]> = [];
const emptyRows = () => empty;
