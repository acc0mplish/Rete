import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { InventoryResult, MemberScopePage } from "./contracts.ts";
import { ShareReaderList } from "./ShareReaderList.tsx";
import { canReadShareViewers, readShareViewers, type ShareReaderProps } from "./shareReaders.ts";
import { useLoad } from "./useLoad.ts";

type CurrentShareReaderProps = ShareReaderProps & {
  isCurrent: () => boolean;
  onInvalid: () => void;
};

type ShareReadersProps = CurrentShareReaderProps & {
  open: boolean;
  onToggle: () => void;
};

const FIRST_PAGE: readonly (string | null)[] = [null];
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function checkCurrent({ isCurrent, onInvalid }: CurrentShareReaderProps) {
  if (isCurrent()) return true;
  onInvalid();
  return false;
}

function ShareReaderPanel(props: CurrentShareReaderProps) {
  const [request, setRequest] = useState({ cursors: FIRST_PAGE, version: 0 });
  const { cursors, version } = request;
  const { row, session } = props;
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const read = useCallback(async (signal: AbortSignal): Promise<InventoryResult<MemberScopePage>> => {
    if (signal.aborted || !checkCurrent(latest.current)) return UNAVAILABLE;
    const current = latest.current;
    let result: InventoryResult<MemberScopePage>;
    try {
      result = await readShareViewers({
        inventory: current.inventory,
        row: current.row,
        session: current.session,
        onAccessError: current.onAccessError,
      }, cursors, signal);
    } catch {
      result = UNAVAILABLE;
    }
    if (signal.aborted || !checkCurrent(latest.current)) return UNAVAILABLE;
    return result;
  }, [cursors]);

  const key = JSON.stringify([
    session.organization.id, session.principal.id, session.scopeRevision, session.syncedAt,
    row.grantId, row.id, row.siteId, row.generation, row.teamId, row.teamLabel, row.expiresAt,
    cursors, version,
  ]);
  const state = useLoad(key, read);
  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  const failed = state.kind === "error";
  const number = cursors.length;
  const nextCursor = page?.nextCursor ?? null;

  function load(nextCursors: readonly (string | null)[]) {
    if (!checkCurrent(props)) return;
    setRequest(current => current === request ? { cursors: nextCursors, version: version + 1 } : current);
  }

  return (
    <>
      {page ? <>
        <ShareReaderList page={page} number={number} />
        <button type="button" className="rm-assignment-button" data-testid="share-readers-prev" disabled={number === 1}
          onClick={() => { if (number > 1) load(cursors.slice(0, -1)); }}>이전</button>
        <button type="button" className="rm-assignment-button" data-testid="share-readers-next" disabled={nextCursor === null}
          onClick={() => { if (nextCursor !== null) load([...cursors, nextCursor]); }}>다음</button>
      </> : failed && state.error.status === 404 ? (
        <p role="status" data-testid="share-readers-stale">공유가 변경되었거나 만료되었습니다. 공유를 다시 조회해 주세요.</p>
      ) : failed ? <>
        <p role="status">조회자를 불러오지 못했습니다.</p>
        <button type="button" className="rm-assignment-button" data-testid="share-readers-retry"
          onClick={() => load(FIRST_PAGE)}>다시 시도</button>
      </> : <p role="status">조회자를 불러오는 중…</p>}
    </>
  );
}

export function ShareReaders({ open, onToggle, ...props }: ShareReadersProps) {
  const id = useId();
  if (!canReadShareViewers(props)) return null;

  return (
    <div>
      <button type="button" className="rm-assignment-button" aria-controls={id} aria-expanded={open} data-testid="share-readers-toggle"
        onClick={() => { if (checkCurrent(props)) onToggle(); }}>조회자 {open ? "닫기" : "보기"}</button>
      <div id={id} hidden={!open}>
        {open && <ShareReaderPanel {...props} />}
      </div>
    </div>
  );
}
