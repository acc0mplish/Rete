import { useId, useLayoutEffect, useSyncExternalStore } from "react";
import type { BrowserFileDropQueue } from "../lib/browser-file-drop";
import { dropBlock } from "../lib/drop-access";
import type { Lang } from "../lib/i18n";
import "./transferDropZone.css";
import "./browserFileDrop.css";

export { BrowserFileDropQueue } from "../lib/browser-file-drop";

const copy = {
  en: {
    title: "Browser file drop", hint: "Drop files here to review for local staging.",
    upload: "Upload", download: "Download", direct: "Direct", relay: "Relay",
    count: "Files", approve: "Allow reading and local staging", large: "Confirm local staging of a large selection.",
    retry: "Allow reading again", cancel: "Clear local files",
    disabled: "File drop is off.", disconnected: "Connect a session to drop files.",
    direction: "File drop is unavailable in this direction.", policy: "File policy blocks this direction.",
    unsupported: "File transfer was not negotiated.", relayLimit: "Selection exceeds the 50 MiB relay limit.",
    invalid: "Selection is invalid or includes unsupported items.",
    contextChanged: "Transfer context changed. Drop again.", foreign: "Drop a fresh selection of browser files.",
    ready: "Awaiting permission", pending: "Queued", receiving: "Reading locally",
    complete: "Staged in local test queue", failed: "Read failed", cancelled: "Cleared",
  },
  ko: {
    title: "브라우저 파일 드롭", hint: "파일을 여기에 놓으면 로컬 대기열에 담기 전에 검토할 수 있습니다.",
    upload: "보내기", download: "받기", direct: "직접 연결", relay: "중계",
    count: "파일 수", approve: "파일 읽기 및 로컬 보관 허용", large: "대용량 파일을 로컬에 보관할지 확인하세요.",
    retry: "파일 다시 읽기 허용", cancel: "로컬 파일 지우기",
    disabled: "파일 드롭이 꺼져 있습니다.", disconnected: "파일을 놓으려면 세션을 연결하세요.",
    direction: "이 방향에서는 파일을 놓을 수 없습니다.", policy: "파일 정책이 이 방향의 전송을 차단합니다.",
    unsupported: "연결에서 파일 전송을 사용할 수 없습니다.", relayLimit: "선택한 파일이 중계 한도 50 MiB를 초과합니다.",
    invalid: "선택이 올바르지 않거나 지원하지 않는 항목이 있습니다.",
    contextChanged: "전송 조건이 바뀌었습니다. 파일을 다시 놓으세요.", foreign: "브라우저에서 파일을 새로 놓으세요.",
    ready: "허용 대기", pending: "읽기 대기", receiving: "로컬에서 읽는 중",
    complete: "로컬 테스트 대기열에 보관됨", failed: "읽기 실패", cancelled: "지워짐",
  },
} as const;

export function BrowserFileDrop({ queue, lang }: { queue: BrowserFileDropQueue; lang: Lang }) {
  const title = useId();
  const { source } = queue;
  const access = useSyncExternalStore(source.subscribe, source.snapshot);
  const { rows, bytes, large, busy, reason } = useSyncExternalStore(queue.subscribe, queue.snapshot);
  useLayoutEffect(queue.connect, [queue]);
  const words = copy[lang];
  const blocked = dropBlock(access);
  const notice = blocked ?? reason;
  const reviewing = rows.some(({ state }) => state === "ready");
  const failed = rows.some(({ state }) => state === "failed");
  const accepting = !blocked && !reviewing && !busy;

  return <section className="transfer-drop browser-file-drop" lang={lang} aria-labelledby={title}
    data-testid="browser-file-drop">
    <h2 id={title}>{words.title}</h2>
    <p>{words[access.direction]} · {words[access.route]}</p>
    <div className="transfer-drop__target" data-testid="browser-drop-target" aria-disabled={!accepting}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = accepting && event.dataTransfer.types.includes("Files") ? "copy" : "none";
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        queue.offer(event.dataTransfer, event.nativeEvent.isTrusted);
      }}>
      <p role="status" data-testid="browser-drop-status" data-reason={notice ?? ""}>
        {notice ? words[notice] : words.hint}
      </p>
    </div>
    {rows.length > 0 && <>
      <p>{words.count} {rows.length} · {bytes.toLocaleString(lang)} B</p>
      {reviewing && large && <p className="transfer-drop__warning">{words.large}</p>}
      <ol>
        {rows.map((row) => <li key={row.id} data-testid={`browser-drop-row-${row.id}`} data-state={row.state}>
          <span>{words[row.state]}</span>
          <progress aria-label={`${words.count} ${row.id + 1}`} max={row.size || 1}
            value={row.size ? row.bytes : Number(row.state === "complete")} />
          <span>{row.bytes.toLocaleString(lang)} / {row.size.toLocaleString(lang)} B</span>
        </li>)}
      </ol>
      <div className="transfer-drop__actions">
        {!busy && (reviewing || failed) && <button type="button" data-testid="browser-drop-approve"
          disabled={!!blocked} onClick={(event) => {
            if (event.nativeEvent.isTrusted) void queue.approve(reviewing ? "start" : "retry");
          }}>{reviewing ? words.approve : words.retry}</button>}
        <button type="button" data-testid="browser-drop-clear" onClick={queue.cancel}>{words.cancel}</button>
      </div>
    </>}
  </section>;
}
