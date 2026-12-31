import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BrowserFileDrop, BrowserFileDropQueue } from "./BrowserFileDrop";
import { hasSessionFileDropScope, sessionFileDropSource, type SessionFileDropBinding } from "../lib/session-file-drop";
import { dropBlock, type DropAccess } from "../lib/drop-access";
import type { RemoteSession } from "../lib/session";
import type { LocalFiles } from "../lib/files";
import type { TransferRow } from "../lib/transfer-queue";
import { offerCompletedDrop, type DropOfferOutcome } from "../lib/transfer-session-offer";
import { loadModuleEntry, type ClipboardFilesEntry } from "../modules/runtime";
import { useLang } from "../lib/i18n";
import { store } from "../lib/store";
import "./management/klic.css";
import "./sessionFileDrop.css";

const sendCopy = {
  en: {
    offer: "Offer staged files",
    sending: "Offering the staged files to the session…",
    sent: "The staged files were offered to the remote session.",
    failed: "The staged files could not be offered to the session.",
    unavailable: "The file transfer module is unavailable in this build.",
    retry: "Offer files again",
  },
  ko: {
    offer: "보관한 파일 전송",
    sending: "보관한 파일을 세션에 전송 요청하는 중…",
    sent: "보관한 파일을 원격 세션에 전송 요청했습니다.",
    failed: "보관한 파일을 세션에 전송 요청하지 못했습니다.",
    unavailable: "이 빌드에서는 파일 전송 모듈을 사용할 수 없습니다.",
    retry: "파일 다시 전송",
  },
} as const;

type SendState = "idle" | "sending" | Exclude<DropOfferOutcome, "stale">;

function canOffer(access: DropAccess, session: RemoteSession): boolean {
  return dropBlock(access) === null &&
    access.direction === "upload" &&
    access.negotiated.clipboard === true &&
    session.state === "live" &&
    session.sid !== null &&
    session.qualityConnection !== null &&
    session.clipboardSync === true &&
    !session.viewOnly &&
    !session.viewOnlyPending &&
    session.viewOnlyLocked === false;
}

function isStaged(rows: readonly TransferRow[]): boolean {
  return rows.length > 0 && rows.every((row) => row.state === "complete");
}

export default function SessionFileDrop({ session, binding }: {
  session: RemoteSession;
  binding: SessionFileDropBinding;
}) {
  const lang = useLang();
  const queue = useMemo(() => new BrowserFileDropQueue(sessionFileDropSource(session, binding, store, document)),
    [session, binding]);
  const { source } = queue;
  const access = useSyncExternalStore(source.subscribe, source.snapshot);
  const view = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const [send, setSend] = useState<SendState>("idle");
  const inFlight = useRef(false);
  const request = useRef(0);
  const mounted = useRef(true);
  const sentBatch = useRef<readonly TransferRow[] | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current += 1;
      inFlight.current = false;
    };
  }, []);

  // A new grant or a changed batch invalidates any pending completion; it never
  // offers anything by itself.
  useEffect(() => {
    request.current += 1;
    inFlight.current = false;
    sentBatch.current = null;
    setSend("idle");
  }, [access, view.rows]);

  function startOffer() {
    if (inFlight.current) return;
    if (!canOffer(access, session)) return;
    const rows = queue.snapshot().rows;
    if (rows !== view.rows || !isStaged(rows)) return;
    if (sentBatch.current === rows) return;
    const capturedAccess = queue.source.snapshot();
    if (capturedAccess !== access) return;
    const connection = session.qualityConnection;
    const sid = session.sid;
    if (sid === null || !canOffer(capturedAccess, session)) return;

    inFlight.current = true;
    const token = ++request.current;
    const stillAllowed = () => mounted.current && request.current === token &&
      queue.snapshot().rows === rows &&
      queue.source.snapshot() === capturedAccess &&
      session.sid === sid &&
      session.qualityConnection === connection &&
      canOffer(capturedAccess, session);
    setSend("sending");
    void offerCompletedDrop(queue, {
      offerFiles: (files: LocalFiles) => session.offerStagedFiles(files),
    }, {
      loadFiles: async () => {
        const loaded = await loadModuleEntry<ClipboardFilesEntry>("clipboard.files");
        return {
          LocalFiles: {
            fromDataTransfer: (dt: DataTransfer) => loaded.LocalFiles.fromStagedDrop(dt, sid, stillAllowed),
          },
        };
      },
      stillAllowed,
    }).then((outcome) => {
      if (!mounted.current || request.current !== token) return;
      if (queue.snapshot().rows !== rows || queue.source.snapshot() !== capturedAccess) return;
      inFlight.current = false;
      if (outcome === "sent") sentBatch.current = rows;
      setSend(outcome === "stale" ? "idle" : outcome);
    }, () => {
      if (!mounted.current || request.current !== token) return;
      if (queue.snapshot().rows !== rows || queue.source.snapshot() !== capturedAccess) return;
      inFlight.current = false;
      setSend("failed");
    });
  }

  if (!hasSessionFileDropScope(access)) return null;
  const words = sendCopy[lang];
  const staged = isStaged(view.rows);
  const offerable = canOffer(access, session);
  return (
    <div className="rete-ms session-file-drop">
      <BrowserFileDrop queue={queue} lang={lang} />
      {offerable && staged && send === "idle" && (
        <div className="session-file-drop__send">
          <button type="button" data-testid="session-drop-send-button" onClick={startOffer}>
            {words.offer}
          </button>
        </div>
      )}
      {view.rows.length > 0 && send !== "idle" && (
        <div className="session-file-drop__send">
          <p role="status" data-testid="session-drop-send" data-state={send}>{words[send]}</p>
          {offerable && (send === "failed" || send === "unavailable") && (
            <button type="button" data-testid="session-drop-send-retry" disabled={inFlight.current}
              onClick={startOffer}>{words.retry}</button>
          )}
        </div>
      )}
    </div>
  );
}
