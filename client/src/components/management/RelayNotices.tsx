import { useId, useLayoutEffect, useRef, useState } from "react";
import { recordRelayNoticePage, type RelayNoticeVisits } from "../../../management/relayNoticeValidation.ts";
import type {
  Inventory, InventoryError, ManagementSession, RelayNoticeItem, RelayNoticePage, RelayNoticeResult, ScopeRevision,
} from "./contracts.ts";
import { RelayNoticeList } from "./RelayNoticeList.tsx";
import { useRelayOwner, type RelayNoticeApproval, type RelayOwnerMethods } from "./useRelayOwner.ts";
import "./relayNotices.css";

type Props = {
  read: NonNullable<Inventory["getRelayNotices"]>;
  readDevices: NonNullable<Inventory["getRelayNoticeDevices"]>;
  acknowledge: NonNullable<Inventory["ackRelayNotice"]>;
  owners?: RelayOwnerMethods | undefined;
  listVersion?: number;
  session: ManagementSession;
  onAccessError: (error: InventoryError) => void;
};
type Operation = "list" | "devices" | "ack" | "owner-read" | "owner-write";
type Pending = { controller: AbortController; operation: Operation; visible: boolean; timer: number };
const unavailable = "중계 알림을 불러올 수 없습니다. 다시 조회해 주세요.";
const ownerStale = "현재 담당을 확인할 수 없습니다. 전체 목록과 담당을 다시 조회해 주세요.";
const stale = "중계 알림이 변경되었거나 확인 상태를 알 수 없습니다. 전체 목록을 다시 조회해 주세요.";

export function RelayNotices({ read, readDevices, acknowledge, owners, listVersion, session, onAccessError }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<readonly RelayNoticeItem[] | null>(null);
  const [page, setPage] = useState<RelayNoticePage | null>(null);
  const [confirmation, setConfirmation] = useState<RelayNoticeApproval>(null);
  const mounted = useRef(false);
  const previousListVersion = useRef(listVersion);
  const visits = useRef<RelayNoticeVisits>(new Map());
  const active = useRef<Pending | null>(null);
  const { scopeRevision } = session;
  const owner = useRelayOwner({ methods: owners, scopeRevision, confirmation, setConfirmation, run, accept,
    hideRequest: () => {
      const request = active.current;
      if (request?.operation === "owner-read" || request?.operation === "owner-write") request.visible = false;
    },
  });
  const sites = new Map(session.scope.sites.map(site => [site.id, site.label] as const));

  // ServiceOperations keys this card by session, including the scope revision.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const request = active.current;
      active.current = null;
      if (!request) return;
      window.clearTimeout(request.timer);
      request.controller.abort();
    };
  }, []);

  useLayoutEffect(() => {
    if (previousListVersion.current === listVersion) return;
    previousListVersion.current = listVersion;
    if (!owners) return;
    if (active.current) active.current.visible = false;
    clear();
    if (open) setError(ownerStale);
  }, [listVersion, open, owners]);

  function clear() {
    visits.current.clear();
    setItems(null);
    setPage(null);
    setConfirmation(null);
    owner.clear();
  }

  function accept<T extends { readonly scopeRevision: ScopeRevision }>(
    result: RelayNoticeResult<T>, signal: AbortSignal,
  ) {
    if (mounted.current && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    const request = active.current;
    if (!request?.visible || request.controller.signal !== signal) return;
    signal.throwIfAborted();
    if (!result.ok) throw new Error(result.error.status === 409 ? stale : unavailable);
    if (result.data.scopeRevision !== scopeRevision) throw new Error(stale);
    return result.data;
  }

  async function run(operation: Operation, perform: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    let timer = 0;
    const deadline = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        controller.abort();
        reject(new Error(unavailable));
      }, 15_000);
    });
    const request = { controller, operation, visible: true, timer };
    active.current = request;
    setBusy(true);
    try {
      await Promise.race([deadline, perform(controller.signal)]);
    } catch (failure) {
      if (active.current === request && request.visible) {
        clear();
        const ownerOperation = operation === "owner-read" || operation === "owner-write";
        const staleNotice = operation === "ack" || (failure instanceof Error && failure.message === stale);
        setError(ownerOperation ? ownerStale : staleNotice ? stale : unavailable);
      }
    } finally {
      window.clearTimeout(timer);
      if (active.current === request) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  async function load(signal: AbortSignal) {
    clear();
    setError(null);
    const response = accept(await read({ scopeRevision, signal }), signal);
    if (response) setItems(response.items);
  }

  function toggle() {
    const request = active.current;
    if (!open) {
      setOpen(true);
      if (request && !request.visible) {
        setError(request.operation === "owner-write" ? ownerStale : request.operation === "ack" ? stale : "조회 중에 중계 알림을 닫았습니다. 다시 시도해 주세요.");
      } else if (!error) void run("list", load);
      return;
    }
    // Keep one request pending so closing before headers cannot hide a session denial.
    if (request) {
      request.visible = false;
      if (request.operation === "ack") setError(stale);
      if (request.operation === "owner-write") setError(ownerStale);
    }
    clear();
    setOpen(false);
  }

  function loadDevices(item: RelayNoticeItem, offset: number) {
    void run("devices", async signal => {
      setConfirmation(null);
      owner.clear();
      const { pool, revision, affected, unread } = item;
      const data = accept(await readDevices({ pool, revision, offset }, { scopeRevision, signal }), signal);
      if (!data) return;
      if (data.pool !== pool || data.revision !== revision || data.offset !== offset ||
        data.affected !== affected || data.unread !== unread ||
        data.items.some(device => !sites.has(device.siteId)) ||
        !recordRelayNoticePage(visits.current, data)) throw new Error(stale);
      setPage(data);
    });
  }

  function confirm(item: RelayNoticeItem) {
    if (confirmation !== item) return;
    void run("ack", async signal => {
      const { pool, revision, affected } = item;
      const result = accept(await acknowledge({ pool, revision }, { scopeRevision, signal }), signal);
      if (!result) return;
      if (result.pool !== pool || result.revision !== revision || result.affected !== affected ||
        result.acknowledged !== true) throw new Error(stale);
      await load(signal);
    });
  }

  const scopeChanged = page?.items.some(device => !sites.has(device.siteId));
  const problem = scopeChanged ? stale : error;
  return <section className="org-card relay-notices" aria-labelledby={`${id}-title`}>
    <header className="org-card__head">
      <h2 id={`${id}-title`} className="org-card__title">중계 알림</h2>
      <button type="button" className="org-button" data-testid="relay-notice-toggle" aria-expanded={open}
        aria-controls={id} onClick={toggle}>{open ? "중계 알림 닫기" : "중계 알림 열기"}</button>
    </header>
    <div id={id} hidden={!open}>
      {open && <>
        <button type="button" className="org-button" data-testid="relay-notice-refresh" disabled={busy}
          onClick={() => void run("list", load)}>{problem ? "다시 시도" : "다시 조회"}</button>
        {busy && <p role="status">중계 알림을 처리하는 중입니다.</p>}
        {problem && <p role="alert">{problem}</p>}
        {items && !problem && <RelayNoticeList items={items} busy={busy} page={page} sites={sites}
          ackItem={confirmation && !("ownerId" in confirmation) ? confirmation : null}
          onDevices={loadDevices} onReviewAck={setConfirmation} onAck={confirm}
          onCancelAck={() => setConfirmation(null)} owner={owners ? owner : undefined} actorId={session.principal.id} />}
      </>}
    </div>
  </section>;
}
