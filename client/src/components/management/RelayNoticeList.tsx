import { useRef } from "react";
import { RelayOwners } from "./RelayOwners.tsx";
import type { useRelayOwner } from "./useRelayOwner.ts";
import type { RelayNoticeItem, RelayNoticePage } from "./contracts.ts";
import { RelayNoticeConfirm } from "./RelayNoticeConfirm.tsx";
import { RelayNoticeDevices, RelayNoticeTime } from "./RelayNoticeDevices.tsx";

export function RelayNoticeList({ items, busy, page, sites, ackItem, onDevices, onReviewAck,
  onAck, onCancelAck, owner, actorId }: {
  items: readonly RelayNoticeItem[];
  busy: boolean;
  page: RelayNoticePage | null;
  sites: ReadonlyMap<string, string>;
  ackItem: RelayNoticeItem | null;
  onDevices: (item: RelayNoticeItem, offset: number) => void;
  onReviewAck: (item: RelayNoticeItem) => void;
  onAck: (item: RelayNoticeItem) => void;
  onCancelAck: () => void;
  owner: ReturnType<typeof useRelayOwner> | undefined;
  actorId: string;
}) {
  return <>
    <p>미확인 묶음 {items.filter(item => item.unread > 0).length}개</p>
    {items.length === 0 ? <p role="status">중계 알림이 없습니다.</p> :
      <ul className="relay-notice-list">
        {items.map(item => <li key={item.pool} className="relay-notice-item" data-testid="relay-notice-row">
          <h3>중계 번호 {item.pool}</h3>
          <dl>
            <div><dt>영향 대수</dt><dd>{item.affected}대</dd></div>
            <div><dt>미확인 대수</dt><dd>{item.unread}대</dd></div>
            <div><dt>최신 실패 시각</dt><dd><RelayNoticeTime value={item.lastFailureAt} /></dd></div>
          </dl>
          <div className="relay-notice-actions">
            <button type="button" className="org-button" data-testid="relay-notice-open"
              disabled={busy} onClick={() => onDevices(item, 0)}>영향 기기 열기</button>
            <button type="button" className="org-button" data-testid="relay-notice-ack"
              disabled={busy || item.unread === 0} onClick={() => onReviewAck(item)}>묶음 확인</button>
          </div>
          {page?.pool === item.pool && <RelayNoticeDevices page={page} sites={sites} busy={busy}
            onPage={offset => onDevices(item, offset)} />}
          {ackItem === item && <RelayNoticeConfirm pool={item.pool} affected={item.affected}
            unread={item.unread} busy={busy} onConfirm={() => onAck(item)} onCancel={onCancelAck} />}
          {owner && <OwnerControls item={item} owner={owner} actorId={actorId} busy={busy} />}
        </li>)}
      </ul>}
  </>;
}

function OwnerControls({ item, owner, actorId, busy }: {
  item: RelayNoticeItem;
  owner: ReturnType<typeof useRelayOwner>;
  actorId: string;
  busy: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const view = owner.view?.item === item ? owner.view : null;
  return <>
    <div className="relay-notice-actions">
      <button type="button" className="org-button" data-testid="relay-owner-open" ref={trigger}
        disabled={!view && busy} aria-expanded={!!view}
        onClick={() => view ? close() : owner.open(item)}>담당 관리</button>
    </div>
    {view && <RelayOwners view={view} actorId={actorId} approval={owner.approval} busy={busy}
      onRead={owner.read} onClose={close} onReview={owner.review} onConfirm={owner.confirm} onCancel={owner.cancel} />}
  </>;

  function close() {
    owner.close();
    trigger.current?.focus();
  }
}
