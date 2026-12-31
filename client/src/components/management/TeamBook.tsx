import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  DeviceRecord, Inventory, InventoryError, LoadState, ManagementSession,
  TeamBookCommand, TeamBookPage, TeamBookResult,
} from "./contracts.ts";
import { deviceReaderTarget } from "./MemberScopes.tsx";
import { DeviceShareFilters } from "./DeviceShareFilters.tsx";
import { TeamBookSearch } from "./TeamBookSearch.tsx";
import { TeamBookTrash } from "./TeamBookTrash.tsx";
import { addressBookTrashReader, type AddressBookTrashInventory } from "../../../management/addressBookTrash.ts";
import { ShareReaders } from "./ShareReaders.tsx";
import { deviceExpiryLabel } from "./deviceExpiryLabel.ts";
import { filterDeviceShares, isShareDue } from "./deviceShares.ts";
import type { DeviceShareFilter } from "./deviceShares.ts";
import { invalidateTeamBooks, subscribeTeamBookInvalidation } from "./teamBookInvalidation.ts";
import "./teamBook.css";
import "./deviceShares.css";

type Target = NonNullable<ReturnType<typeof deviceReaderTarget>> & { editVersion: string };
type Snapshot = { page: TeamBookPage; deadline: number; sequence: number };
type ReaderSelection = { snapshot: Snapshot; grantId: string };
type Confirmation = { action: "share"; teamId: string } | { action: "revoke"; grantId: string };
const initialShareFilter: DeviceShareFilter = { query: "", soon: false };
const ignoreReaderInvalidation = () => {};
const invalidatedMessage = "팀 주소록이 변경되었습니다. 다시 조회해 주세요.";

const formatExpiry = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function teamBookDeadline(page: TeamBookPage, startedAt: number): number {
  const asOf = Date.parse(page.asOf);
  return page.items.reduce((deadline, item) =>
    Math.min(deadline, startedAt + (Date.parse(item.expiresAt) - asOf)), Infinity);
}

export function teamBookRows(page: TeamBookPage, session: ManagementSession, target: Target | null) {
  const sites = new Set(session.scope.sites.map(site => site.id));
  return page.items.filter(item => sites.has(item.siteId) && (!target ||
    (item.id === target.device && item.siteId === target.siteId && item.generation === target.generation)));
}

export function teamBookTarget(id: string, detail: LoadState<DeviceRecord> | undefined, session: ManagementSession): Target | null {
  if (session.principal.role !== "admin" || !session.permissions.organization ||
      detail?.kind !== "ready" || detail.refreshing) return null;
  const target = deviceReaderTarget(id, detail.data, session);
  const { editVersion } = detail.data;
  return target && editVersion && /^[0-9a-f]{64}$/.test(editVersion) ? { ...target, editVersion } : null;
}

type Props = {
  inventory: Pick<Inventory, "teamBook" | "listMemberScopes"> & Partial<AddressBookTrashInventory>;
  session: ManagementSession;
  id: string | null;
  detail?: LoadState<DeviceRecord>;
  checking: boolean;
  onAccessError: (error: InventoryError) => void;
  onReaderAccessError?: (error: InventoryError) => void;
};

export function TeamBook({ inventory, session, id, detail, checking, onAccessError, onReaderAccessError }: Props) {
  // Only an actual scoped reader exposes deletion recovery; the active
  // team-book lookup alone cannot list retained rows or restore them.
  const trashReader = addressBookTrashReader(inventory);
  const trash = !checking && id === null && trashReader &&
    session.principal.role === "admin" && session.permissions.organization && session.permissions.clients
    ? <TeamBookTrash key={JSON.stringify(["TeamBookTrash", session.organization.id, session.principal.id,
      session.scopeRevision, session.scope.sites.map(site => site.id)])}
      inventory={trashReader} session={session} onAccessError={onAccessError} />
    : null;
  if (checking || session.teamBookSupported !== true || !session.permissions.clients || !inventory.teamBook) return trash;
  const target = id === null ? null : teamBookTarget(id, detail, session);
  if (id !== null && !target) return null;
  const key = JSON.stringify([session.organization.id, session.principal.id, session.principal.role,
    session.scopeRevision, session.scope.sites.map(site => site.id), target]);
  return <>
    <TeamBookPanel key={key} inventory={inventory} session={session} target={target}
      onAccessError={onAccessError} onReaderAccessError={onReaderAccessError ?? onAccessError} />
    {trash}
  </>;
}

function TeamBookPanel({ inventory, session, target, onAccessError, onReaderAccessError }: Pick<Props, "inventory" | "session" | "onAccessError"> & {
  onReaderAccessError: Props["onAccessError"];
  target: Target | null;
}) {
  const sectionId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const [teamId, setTeamId] = useState("");
  const [shareFilter, setShareFilter] = useState(initialShareFilter);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [readerSelection, setReaderSelection] = useState<ReaderSelection | null>(null);
  const request = useRef<AbortController | null>(null);
  const current = useRef<Snapshot | null>(null);
  const sequence = useRef(0);
  const invalidationOwner = useRef({});
  const invalidationGeneration = useRef(0);
  const canViewCoverage = target === null && session.principal.role === "admin" &&
    session.permissions.organization;

  const isSnapshotCurrent = useCallback(() => snapshot !== null &&
    current.current === snapshot && !document.hidden && performance.now() < snapshot.deadline, [snapshot]);

  const invalidateReaderSelection = useCallback(() => {
    if (readerSelection === null || current.current !== readerSelection.snapshot) return;
    setReaderSelection(selected => selected === readerSelection ? null : selected);
  }, [readerSelection]);

  function toggleReaders(grantId: string) {
    if (snapshot === null || !isSnapshotCurrent() || confirmation !== null) return;
    setReaderSelection(selected => selected?.grantId === grantId && selected.snapshot === snapshot
      ? null : { snapshot, grantId });
  }

  const clearSnapshot = useCallback(() => {
    current.current = null;
    setSnapshot(null);
    setTeamId("");
    setShareFilter(initialShareFilter);
    setConfirmation(null);
    setReaderSelection(null);
  }, []);

  function expire() {
    clearSnapshot();
    setMessage("공유가 만료되었습니다. 다시 조회해 주세요.");
  }

  useLayoutEffect(() => {
    setOpen(false);
    setBusy(false);
    setMessage("");
    clearSnapshot();
    return () => {
      request.current?.abort();
      request.current = null;
      current.current = null;
    };
  }, [clearSnapshot, inventory, session]);

  useLayoutEffect(() => {
    if (!open) return;
    return subscribeTeamBookInvalidation(invalidationOwner.current, () => {
      invalidationGeneration.current += 1;
      clearSnapshot();
      setMessage(invalidatedMessage);
    });
  }, [clearSnapshot, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const checkExpiry = () => {
      const value = current.current;
      if (value && performance.now() >= value.deadline) expire();
    };
    const visibility = () => {
      if (document.hidden) {
        request.current?.abort();
        clearSnapshot();
        setMessage("");
      } else {
        checkExpiry();
      }
    };
    const timer = snapshot && Number.isFinite(snapshot.deadline)
      ? window.setTimeout(checkExpiry, Math.max(0, Math.ceil(snapshot.deadline - performance.now())))
      : undefined;
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", checkExpiry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", checkExpiry);
    };
  }, [open, snapshot]);

  async function load(command: TeamBookCommand | null) {
    if (request.current || document.hidden || !inventory.teamBook) return;
    const controller = new AbortController();
    const startedAt = performance.now();
    const generation = invalidationGeneration.current;
    request.current = controller;
    clearSnapshot();
    setMessage("");
    setBusy(true);
    let result: TeamBookResult | null;
    try {
      result = await inventory.teamBook(command, {
        scopeRevision: session.scopeRevision, signal: controller.signal, admin: session.principal.role === "admin",
        ...(command === null && canViewCoverage ? { includeCoverage: true as const } : {}),
      });
    } catch {
      result = null;
    }
    if (command && result?.ok) invalidateTeamBooks(invalidationOwner.current);
    if (request.current !== controller) return;
    request.current = null;
    setBusy(false);
    if (controller.signal.aborted || document.hidden) return;
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
      return;
    }
    if (generation !== invalidationGeneration.current) return;
    if (result?.ok && result.data.scopeRevision === session.scopeRevision) {
      const deadline = teamBookDeadline(result.data, startedAt);
      if (!(performance.now() < deadline)) {
        expire();
        return;
      }
      const next = { page: result.data, deadline, sequence: ++sequence.current };
      current.current = next;
      setSnapshot(next);
    } else {
      setMessage(result && !result.ok && result.error.status === 409
        ? "공유 정보가 변경되었습니다. 다시 조회해 주세요."
        : "팀 주소록 결과를 확인하지 못했습니다. 다시 조회해 주세요.");
    }
  }

  const page = snapshot?.page;
  const rows = page ? teamBookRows(page, session, target) : [];
  const coverage = canViewCoverage ? page?.coverage : undefined;
  const showCoverage = coverage && rows.length === page?.items.length && isSnapshotCurrent() &&
    [coverage.registered, coverage.shared, coverage.unshared].every(count => Number.isSafeInteger(count) && count >= 0) &&
    coverage.shared === new Set(rows.map(row => row.id)).size &&
    coverage.registered - coverage.shared === coverage.unshared;
  const filteredShares = page && target !== null ? filterDeviceShares(rows, page.asOf, shareFilter) : null;
  const shareTeam = page?.teams.find(team => team.id === teamId);
  const confirmedTeam = confirmation?.action === "share"
    ? page?.teams.find(team => team.id === confirmation.teamId) : undefined;
  const confirmedRow = confirmation?.action === "revoke"
    ? filteredShares?.items.find(row => row.grantId === confirmation.grantId) : undefined;
  const canChange = target !== null && !!page?.revision;

  function confirm() {
    if (!target || !page?.revision || !snapshot || current.current !== snapshot ||
        request.current || document.hidden) return;
    if (performance.now() >= snapshot.deadline) {
      expire();
      return;
    }
    if (confirmedTeam && !rows.some(row => row.teamId === confirmedTeam.id)) {
      void load({ action: "share", revision: page.revision, id: target.device,
        editVersion: target.editVersion, teamId: confirmedTeam.id });
    } else if (confirmedRow) {
      void load({ action: "revoke", revision: page.revision, grantId: confirmedRow.grantId });
    }
  }

  return <section className="rete-team-book" aria-label={target ? "이 기기의 팀 공유" : "팀 주소록"}>
    <button type="button" className="rm-assignment-button" data-testid="team-book-toggle"
      aria-expanded={open} aria-controls={sectionId} disabled={!open && busy} onClick={() => {
        if (open) {
          request.current?.abort();
          clearSnapshot();
          setMessage("");
          setOpen(false);
        } else {
          setOpen(true);
          void load(null);
        }
      }}>팀 주소록</button>
    <div id={sectionId} hidden={!open}>
      {open && <div className="rete-team-book-content">
        <p>공유는 최대 1시간 유지되며 서버가 재시작되면 만료됩니다.</p>
        {busy && <p role="status">팀 주소록을 확인하는 중입니다.</p>}
        {message && <p role="alert" data-testid={message === invalidatedMessage ? "team-book-invalidated" : undefined}>
          {message}
        </p>}
        {!busy && <button type="button" className="rm-assignment-button" onClick={() => void load(null)}>다시 조회</button>}
        {page && coverage && showCoverage && <p data-testid="team-book-registry">
          등록 기기 {coverage.registered}대 · 공유 {coverage.shared}대 · 미공유 {coverage.unshared}대
          <br />
          조회 시점 기준 검색 전 전체 등록 기기입니다. 팀 공유로 접속 권한이 부여되지 않습니다.
        </p>}
        {snapshot && target === null &&
          <TeamBookSearch key={snapshot.sequence} rows={rows} asOf={snapshot.page.asOf} />}
        {snapshot && page && target !== null && filteredShares && <>
          <DeviceShareFilters value={shareFilter} total={rows.length} expiring={filteredShares.expiring}
            matched={filteredShares.items.length} onChange={next => {
              setShareFilter(next);
              setConfirmation(null);
              setReaderSelection(null);
            }} />
          {canChange && <div className="rete-team-book-actions">
            <label htmlFor={sectionId + "-team"}>공유할 팀</label>
            <select id={sectionId + "-team"} data-testid="team-book-team" value={teamId}
              onChange={event => {
                setTeamId(event.target.value);
                setConfirmation(null);
                setReaderSelection(null);
              }}>
              <option value="">팀 선택</option>
              {page.teams.map(team => <option key={team.id} value={team.id}>{team.label} ({team.id})</option>)}
            </select>
            <button type="button" className="rm-assignment-button" data-testid="team-book-share"
              disabled={!shareTeam || rows.some(row => row.teamId === teamId)}
              onClick={() => {
                setReaderSelection(null);
                setConfirmation({ action: "share", teamId });
              }}>공유</button>
          </div>}
          {filteredShares.items.length > 0 && <ul>
            {filteredShares.items.map(row => {
              const due = isShareDue(row.expiresAt, page.asOf);
              const readersOpen = readerSelection?.snapshot === snapshot && readerSelection.grantId === row.grantId;
              return <li key={row.grantId} className={due ? "rm-device-share-due" : undefined} data-testid="team-book-row">
                <strong><bdi>{row.teamLabel}</bdi> (<bdi>{row.teamId}</bdi>)</strong>
                <span>기기 <bdi>{row.id}</bdi> · 세대 {row.generation} · 사업장 <bdi>{row.siteId}</bdi></span>
                <span>만료 <time dateTime={row.expiresAt}>{formatExpiry.format(new Date(row.expiresAt))} KST</time></span>
                <span>{deviceExpiryLabel(due)}</span>
                {confirmation === null && <ShareReaders key={JSON.stringify([snapshot.sequence, row.grantId])}
                  inventory={inventory} session={session} onAccessError={onReaderAccessError} row={row}
                  open={readersOpen}
                  onToggle={() => toggleReaders(row.grantId)}
                  isCurrent={isSnapshotCurrent}
                  onInvalid={readersOpen ? invalidateReaderSelection : ignoreReaderInvalidation} />}
                {canChange && <button type="button" className="rm-assignment-button" data-testid="team-book-revoke"
                  onClick={() => {
                    setReaderSelection(null);
                    setConfirmation({ action: "revoke", grantId: row.grantId });
                  }}>회수</button>}
              </li>;
            })}
          </ul>}
          {target && (confirmedTeam || confirmedRow) && <div className="rete-team-book-confirm" role="group" aria-label="팀 공유 변경 확인">
            <p>팀 <bdi>{confirmedTeam?.label ?? confirmedRow?.teamLabel}</bdi> ({confirmedTeam?.id ?? confirmedRow?.teamId}),
              기기 <bdi>{target.device}</bdi> · 세대 {target.generation} · 사업장 <bdi>{target.siteId}</bdi>
              {confirmedTeam ? " 공유를 진행할까요?" : " 공유를 회수할까요?"}</p>
            <div className="rete-team-book-actions">
              <button type="button" className="rm-assignment-button" data-testid="team-book-confirm" onClick={confirm}>
                {confirmedTeam ? "공유 확인" : "회수 확인"}
              </button>
              <button type="button" className="rm-assignment-button" onClick={() => setConfirmation(null)}>취소</button>
            </div>
          </div>}
        </>}
      </div>}
    </div>
  </section>;
}
