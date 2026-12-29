import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { dropApprovalBlock, dropBlock, type DropAccess, type DropAccessSource, type DropBlock } from "../lib/drop-access";
import { takeSyntheticDrop, type DropSelection } from "../lib/drop-selection";
import type { Lang } from "../lib/i18n";
import { type SyntheticTransport, TransferQueueModel } from "../lib/transfer-queue";
import styles from "./transferDropZone.css?inline";

const copy = {
  en: {
    title: "File drop", hint: "Drop synthetic files here to review.", web: "Web", desktop: "Desktop",
    upload: "Upload", download: "Download", queue: "File transfer queue", count: "Files",
    disabled: "File drop is off.", disconnected: "Connect a session to drop files.",
    direction: "File drop is unavailable in this direction.", policy: "File policy blocks this direction.",
    unsupported: "File transfer was not negotiated.", relayLimit: "Selection exceeds the 50 MiB relay limit.",
    invalid: "Invalid selection.", contextChanged: "Transfer context changed. Drop again for a new approval.",
    foreign: "Only synthetic files are accepted.", large: "Confirm this large transfer.",
    approve: "Approve transfer", approveLarge: "Approve large transfer", cancel: "Cancel transfer",
    ready: "Awaiting approval", pending: "Queued", receiving: "Transferring",
    complete: "Complete", failed: "Failed", cancelled: "Cancelled",
  },
  ko: {
    title: "파일 드롭", hint: "합성 파일을 여기에 놓고 검토하세요.", web: "웹", desktop: "데스크톱",
    upload: "보내기", download: "받기", queue: "파일 전송 대기열", count: "파일 수",
    disabled: "파일 드롭이 꺼져 있습니다.", disconnected: "파일을 놓으려면 세션을 연결하세요.",
    direction: "이 방향에서는 파일을 놓을 수 없습니다.", policy: "파일 정책이 이 방향의 전송을 차단합니다.",
    unsupported: "연결에서 파일 전송을 사용할 수 없습니다.", relayLimit: "선택한 파일이 중계 한도 50 MiB를 초과합니다.",
    invalid: "선택이 올바르지 않습니다.", contextChanged: "전송 조건이 바뀌었습니다. 다시 놓고 승인하세요.",
    foreign: "합성 파일만 받을 수 있습니다.", large: "대용량 전송을 확인하세요.",
    approve: "전송 승인", approveLarge: "대용량 전송 승인", cancel: "전송 취소",
    ready: "승인 대기", pending: "전송 대기", receiving: "전송 중",
    complete: "완료", failed: "실패", cancelled: "취소됨",
  },
} as const;

type Words = (typeof copy)[Lang];
type Batch = {
  access: DropAccess;
  selection: DropSelection;
  model: TransferQueueModel;
  phase: "review" | "started" | "cancelled";
};

function DropQueue({ batch, rows, words, lang }: {
  batch: Batch;
  rows: ReturnType<TransferQueueModel["snapshot"]>;
  words: Words;
  lang: Lang;
}) {
  return <section aria-label={words.queue} data-testid="drop-queue">
    <h3>{words.queue}</h3>
    <p>{words.count} {rows.length} · {batch.selection.bytes.toLocaleString(lang)} B</p>
    <ol>
      {rows.map((row) => <li key={row.id} data-testid={`drop-row-${row.id}`}
        data-state={batch.phase === "cancelled" && row.state === "ready" ? "cancelled" : row.state}>
        <bdi>{row.path[0]}</bdi>
        <span>{words[batch.phase === "cancelled" && row.state === "ready" ? "cancelled" : row.state]}</span>
        <progress aria-label={row.path[0]} max={row.size || 1}
          value={row.size ? row.bytes : Number(row.state === "complete")} />
        <span>{row.bytes.toLocaleString(lang)} / {row.size.toLocaleString(lang)} B</span>
      </li>)}
    </ol>
  </section>;
}

export function TransferDropZone({ source, lang, read }: {
  source: DropAccessSource;
  lang: Lang;
  read: SyntheticTransport;
}) {
  const title = useId();
  const access = useSyncExternalStore(source.subscribe, source.snapshot);
  const [batch, setBatch] = useState<Batch>();
  const [notice, setNotice] = useState<DropBlock | null>(null);
  const current = useRef<Batch>(undefined);
  const words = copy[lang];

  function publish(next: Batch) {
    current.current = next;
    setBatch(next);
  }

  function stop(active: Batch, reason: DropBlock | null) {
    publish({ ...active, phase: "cancelled" });
    active.model.cancel();
    setNotice(reason);
  }

  useLayoutEffect(() => {
    const check = () => {
      const active = current.current;
      if (!active || active.phase === "cancelled") return;
      if (active.phase === "started" && !active.model.isBusy()) return;
      const reason = dropApprovalBlock(active.access, source.snapshot(), active.selection);
      if (reason) stop(active, reason);
    };
    const unsubscribe = source.subscribe(check);
    check();
    return () => {
      unsubscribe();
      const active = current.current;
      if (active && (active.phase === "review" || active.model.isBusy())) stop(active, "contextChanged");
    };
  }, [source]);

  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const live = source.snapshot();
    const blocked = dropBlock(live);
    if (blocked) {
      setNotice(blocked);
      return;
    }
    const active = current.current;
    if (active?.phase === "review" || active?.model.isBusy()) return;
    const selection = takeSyntheticDrop(event.dataTransfer);
    const reason = selection ? dropBlock(live, selection) : "foreign";
    setNotice(reason);
    if (!selection || reason) return;
    const model = new TransferQueueModel(selection.files, live, read);
    publish({ access: live, selection, model, phase: "review" });
  }

  function approve() {
    const active = current.current;
    if (active?.phase !== "review") return;
    const live = source.snapshot();
    const reason = dropApprovalBlock(active.access, live, active.selection);
    if (reason) {
      stop(active, reason);
      return;
    }
    active.model.setAccess(live);
    publish({ ...active, phase: "started" });
    void active.model.approve(active.model.snapshot().map(({ id }) => id), "start");
  }

  const rows = useSyncExternalStore(
    batch?.model.subscribe ?? subscribeEmpty, batch?.model.snapshot ?? snapshotEmpty,
  );
  const review = batch?.phase === "review";
  const busy = rows.some(({ state }) => state === "pending" || state === "receiving");
  const blocked = dropBlock(access);
  const reason = blocked ?? notice;

  return <section className="transfer-drop" lang={lang} aria-labelledby={title} data-testid="transfer-drop">
    <style>{styles}</style>
    <h2 id={title}>{words.title}</h2>
    <ul className="transfer-drop__directions">
      {(["upload", "download"] as const).map((direction) => {
        const blocked = dropBlock({ ...access, direction });
        return <li key={direction} data-testid={`drop-${direction}`} data-block={blocked ?? ""}
          aria-current={access.direction === direction ? "true" : undefined}>
          {words[access.platform]} · {words[direction]}{blocked && ` · ${words[blocked]}`}
        </li>;
      })}
    </ul>
    <div className="transfer-drop__target" data-testid="drop-target" aria-disabled={!!blocked || review || busy}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const active = current.current;
        event.dataTransfer.dropEffect = dropBlock(source.snapshot()) ||
          active?.phase === "review" || active?.model.isBusy() ? "none" : "copy";
      }}
      onDrop={drop}>
      <p role="status" data-testid="drop-status" data-reason={reason ?? ""}>{reason ? words[reason] : words.hint}</p>
    </div>
    {batch && <DropQueue batch={batch} rows={rows} words={words} lang={lang} />}
    {batch && review && batch.selection.large && <p className="transfer-drop__warning" role="status">{words.large}</p>}
    {batch && (review || busy) && <div className="transfer-drop__actions">
      {review && <button type="button" data-testid="drop-approve" disabled={!!blocked}
        onClick={(event) => { if (event.nativeEvent.isTrusted) approve(); }}>
        {words[batch.selection.large ? "approveLarge" : "approve"]}
      </button>}
      <button type="button" data-testid="drop-cancel" onClick={() => { if (current.current === batch) stop(batch, null); }}>{words.cancel}</button>
    </div>}
  </section>;
}

const emptyRows: ReturnType<TransferQueueModel["snapshot"]> = [];
const snapshotEmpty = () => emptyRows;
const subscribeEmpty = () => () => {};
