import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { addressBookScopeKey } from "../../../management/addressBookAccess.ts";
import {
  addressBookTrashRows, restoreAddressBookRecord, sameAddressBookReview,
  type AddressBookRestore, type AddressBookReview, type AddressBookTrashSnapshot,
} from "../../../management/addressBookTrash.ts";
import "./addressBookTrash.css";

type Props = {
  snapshot: AddressBookTrashSnapshot | null;
  readCurrent: () => AddressBookTrashSnapshot | null;
  // Drop the host snapshot only if its key still matches. Reverification
  // must issue a fresh accountInstance or scopeRevision.
  invalidateScope: (scopeKey: string) => void;
  restore: AddressBookRestore;
  now?: () => number;
};

const time = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul" });
const messages = {
  restored: "항목을 복구했습니다. 접속하려면 새 위임이 필요합니다.",
  expired: "복구 기한이 지났습니다.",
  changed: "항목 또는 범위가 변경되었습니다. 최신 목록에서 다시 검토하세요.",
  unavailable: "복구 결과를 확인할 수 없습니다. 최신 목록을 확인한 후 다시 검토하세요.",
  discarded: "현재 복구 권한과 목록을 다시 확인하세요.",
};

function ScopedTrash({ snapshot, readCurrent, invalidateScope, restore, now = Date.now }: Props & {
  snapshot: AddressBookTrashSnapshot;
}) {
  const heading = useId();
  const [review, setReview] = useState<AddressBookReview | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  const active = useRef<AbortController | null>(null);
  const [completed, setCompleted] = useState<readonly AddressBookReview[]>([]);
  useLayoutEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const timer = setInterval(() => tick(count => count + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  const wasRestored = (candidate: AddressBookReview) =>
    completed.some(previous => sameAddressBookReview(candidate, previous));
  const rows = addressBookTrashRows(snapshot, now()).filter(row => !wasRestored(row.review));
  const selected = review && rows.find(row => !row.expired && sameAddressBookReview(row.review, review));

  async function confirm(selection: AddressBookReview) {
    if (active.current || wasRestored(selection)) return;
    const controller = new AbortController();
    active.current = controller;
    setReview(null);
    setBusy(true);
    setMessage("복구 처리 중입니다.");
    const outcome = await restoreAddressBookRecord(selection, readCurrent, now, restore, controller.signal);
    if (controller.signal.aborted) return;
    active.current = null;
    if (outcome === "denied") {
      invalidateScope(addressBookScopeKey(snapshot.scope));
      return;
    }
    if (outcome === "restored") setCompleted(previous => [...previous, selection]);
    setBusy(false);
    setMessage(messages[outcome]);
  }

  return (
    <section className="address-book-trash" aria-labelledby={heading}>
      <h2 id={heading}>주소록 휴지통</h2>
      <p>복구는 주소록 항목만 되돌립니다. 이전 위임은 폐기되므로 접속하려면 새 위임이 필요합니다.</p>
      {!rows.length && <p>표시할 복구 항목이 없습니다.</p>}
      <ul>
        {rows.map((row, index) => (
          <li key={JSON.stringify([row.label, row.recoverUntil, index])}>
            <strong>{row.label}</strong>
            <span>복구 기한 <time dateTime={new Date(row.recoverUntil).toISOString()}>
              {time.format(row.recoverUntil)} KST
            </time></span>
            {row.expired ? <span>복구 기한이 지났습니다.</span> : row === selected ? (
              <div className="address-book-trash-actions">
                <button type="button" disabled={busy} onClick={() => void confirm(row.review)}>복구 확인</button>
                <button type="button" onClick={() => setReview(null)}>취소</button>
              </div>
            ) : (
              <button type="button" disabled={busy} onClick={() => {
                setReview(row.review);
                setMessage("");
              }}>복구 검토</button>
            )}
          </li>
        ))}
      </ul>
      {review && !selected && <p>선택한 항목이 변경되었거나 복구 기한이 지났습니다. 다시 검토하세요.</p>}
      <p role="status" aria-live="polite">{message}</p>
    </section>
  );
}

export function AddressBookTrash(props: Props) {
  const [denied, setDenied] = useState<ReadonlySet<string>>(() => new Set<string>());
  const { snapshot } = props;
  if (!snapshot) return null;
  const key = addressBookScopeKey(snapshot.scope);
  if (denied.has(key)) return null;
  function invalidateScope(scopeKey: string) {
    setDenied(previous => new Set(previous).add(scopeKey));
    props.invalidateScope(scopeKey);
  }
  return <ScopedTrash key={key} {...props} snapshot={snapshot} invalidateScope={invalidateScope} />;
}
