import { useId, useState, useSyncExternalStore } from "react";
import type { Lang } from "../lib/i18n";
import type { TransferApproval, TransferQueueModel, TransferRow } from "../lib/transfer-queue";
import type { DropAccessSource } from "../lib/drop-access";
import type { FolderQueue } from "../lib/transfer-folder-reader";
import { transferRowBlock } from "../lib/transfer-eligibility";
import { TransferFolderPicker } from "./TransferFolderPicker";
import styles from "./transferQueue.css?inline";

const strings = {
  en: {
    title: "File transfer queue", direct: "Direct connection", relay: "Relay · 50 MiB per selection",
    start: "Approve selected files", retry: "Approve selected retries", cancel: "Cancel transfer",
    up: "Move up", down: "Move down", folder: "Select folder",
    independent: "File transfer", clipboard: "Clipboard files", empty: "No files to review",
    ready: "Awaiting approval", pending: "Queued", receiving: "Receiving", complete: "Complete",
    failed: "Failed", cancelled: "Cancelled", partial: "Some files could not be transferred",
    policy: "File policy blocks this transfer", unsupported: "File transfer is unavailable on this connection",
    relayLimit: "Selected files exceed the 50 MiB relay limit", invalid: "Invalid file selection",
  },
  ko: {
    title: "파일 전송 대기열", direct: "직접 연결", relay: "중계 · 선택 묶음당 50 MiB",
    start: "선택 파일 승인", retry: "선택 파일 재시도 승인", cancel: "전송 취소",
    up: "위로 이동", down: "아래로 이동", folder: "폴더 선택",
    independent: "파일 전송", clipboard: "클립보드 파일", empty: "검토할 파일이 없습니다",
    ready: "승인 대기", pending: "전송 대기", receiving: "수신 중", complete: "완료",
    failed: "실패", cancelled: "취소됨", partial: "일부 파일을 전송하지 못했습니다",
    policy: "파일 정책에서 이 전송을 차단했습니다", unsupported: "이 연결은 파일 전송을 지원하지 않습니다",
    relayLimit: "선택 파일이 중계 한도 50 MiB를 초과합니다", invalid: "파일 선택이 올바르지 않습니다",
  },
} as const;

const selectable = ({ state }: TransferRow) => state === "ready" || state === "failed";

export function TransferQueue({ model, lang, folderSource }: {
  model: TransferQueueModel;
  lang: Lang;
  folderSource?: DropAccessSource;
}) {
  return <>
    <QueuePanel model={model} lang={lang} />
    {folderSource && <TransferFolderPicker source={folderSource} lang={lang}
      renderQueue={(batch) => <QueuePanel model={batch.model} lang={lang} batch={batch} />} />}
  </>;
}

function QueuePanel({ model, lang, batch }: { model: TransferQueueModel; lang: Lang; batch?: FolderQueue }) {
  const title = useId();
  const rows = useSyncExternalStore(model.subscribe, model.snapshot);
  const [selection, setSelection] = useState<{ model: TransferQueueModel; ids: Set<number> }>();
  const selected = selection?.model === model ? selection.ids : new Set<number>();
  const busy = model.isBusy();
  const copy = strings[lang];
  const access = model.access();
  const eligible = rows.filter((row) => selectable(row) && !transferRowBlock(row, access));
  const start = eligible.filter((row) => row.state === "ready" && selected.has(row.id)).map(({ id }) => id);
  const retry = eligible.filter((row) => row.state === "failed" && selected.has(row.id)).map(({ id }) => id);
  const blocked = ([["start", start], ["retry", retry]] as const).flatMap(([action, ids]) => {
    const reason = ids.length ? model.block(ids, action) : null;
    return reason ? [reason] : [];
  });
  const folders = new Map<string, { name: string; origin: TransferRow["origin"]; ids: number[] }>();
  for (const row of eligible) {
    if (row.path.length < 2) continue;
    const name = row.path[0];
    const key = JSON.stringify([row.origin, name]);
    const folder = folders.get(key) ?? { name, origin: row.origin, ids: [] };
    folder.ids.push(row.id);
    folders.set(key, folder);
  }

  function select(ids: readonly number[], checked: boolean) {
    const next = new Set(selected);
    for (const id of ids) {
      if (checked) next.add(id);
      else next.delete(id);
    }
    setSelection({ model, ids: next });
  }

  function approve(ids: readonly number[], action: TransferApproval) {
    if (model.isBusy() || model.block(ids, action)) return;
    select(ids, false);
    if (batch) void batch.approve(ids, action);
    else void model.approve(ids, action);
  }

  const localStatus = lang === "ko"
    ? { complete: "로컬 준비 완료", receiving: "로컬 준비 중" }
    : { complete: "Ready locally", receiving: "Preparing locally" };
  const scopeBlocked = !!batch?.block();
  return (
    <section className="transfer-queue" aria-labelledby={title} lang={lang} data-testid="transfer-queue">
      <style>{styles}</style>
      <h2 id={title}>{copy.title}</h2>
      <p>{copy[access.route]}</p>
      {rows.length === 0 && <p>{copy.empty}</p>}
      {Array.from(folders, ([key, folder]) => (
        <label className="transfer-queue__choice" key={key}>
          <input type="checkbox" disabled={busy} checked={folder.ids.every((id) => selected.has(id))}
            ref={(input) => {
              if (input) input.indeterminate = folder.ids.some((id) => selected.has(id))
                && !folder.ids.every((id) => selected.has(id));
            }}
            onChange={(event) => select(folder.ids, event.currentTarget.checked)} />
          <span>{copy.folder} · {copy[folder.origin]} · <bdi>{folder.name}</bdi></span>
        </label>
      ))}
      {rows.length > 0 && <ol>
        {rows.map((row, index) => {
          const reason = selectable(row) ? transferRowBlock(row, access) : null;
          const reasonId = `${title}-block-${row.id}`;
          return (
            <li key={row.id} data-testid={`transfer-row-${row.id}`} data-state={row.state}>
              <div className="transfer-queue__row">
                <label className="transfer-queue__choice">
                  {selectable(row) && <input type="checkbox" disabled={busy || !!reason}
                    checked={!reason && selected.has(row.id)} aria-describedby={reason ? reasonId : undefined}
                    onChange={(event) => select([row.id], event.currentTarget.checked)} />}
                  <bdi>{row.path.join(" / ")}</bdi>
                </label>
                <p>{copy[row.origin]} · <span role="status">{batch && (row.state === "complete" || row.state === "receiving")
                  ? localStatus[row.state] : copy[row.state]}</span></p>
                {reason && <p id={reasonId} role="status">{copy[reason]}</p>}
                <progress max={row.size || 1} value={row.size ? row.bytes : Number(row.state === "complete")}
                  aria-label={row.path.join(" / ")} />
                <p>{row.bytes.toLocaleString(lang)} / {row.size.toLocaleString(lang)} B</p>
                <div className="transfer-queue__actions">
                  <button type="button" disabled={busy || index === 0} onClick={() => model.move(row.id, -1)}>
                    {copy.up}
                  </button>
                  <button type="button" disabled={busy || index === rows.length - 1} onClick={() => model.move(row.id, 1)}>
                    {copy.down}
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ol>}
      {rows.some((row) => row.state === "complete") && rows.some((row) => row.state === "failed")
        && <p role="status">{batch ? (lang === "ko" ? "일부 파일 준비 실패" : "Some files could not be prepared") : copy.partial}</p>}
      {blocked.length > 0 && <p role="status">{[...new Set(blocked)].map((reason) => copy[reason]).join(" · ")}</p>}
      <div className="transfer-queue__actions">
        <button type="button" disabled={busy || scopeBlocked || !start.length || !!model.block(start, "start")}
          onClick={(event) => { if (!batch || event.nativeEvent.isTrusted) approve(start, "start"); }}>{copy.start}</button>
        {rows.some((row) => row.state === "failed") && <button type="button"
          disabled={busy || scopeBlocked || !retry.length || !!model.block(retry, "retry")}
          onClick={(event) => { if (!batch || event.nativeEvent.isTrusted) approve(retry, "retry"); }}>{copy.retry}</button>}
        {busy && <button type="button" onClick={() => model.cancel()}>{copy.cancel}</button>}
      </div>
    </section>
  );
}
