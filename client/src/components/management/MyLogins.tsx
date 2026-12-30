import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Inventory, InventoryError, LiveInventoryRequest, MyLoginsPage, MyLoginsResult } from "./contracts.ts";
import { useWorkspaceLanguage } from "./workspaceLanguage.ts";
import "./myLogins.css";

const kst = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "medium",
});

type Notice = { kind: "revoked"; count: number } | { kind: "retry"; expected: boolean };

type Props = {
  read: NonNullable<Inventory<LiveInventoryRequest>["myLogins"]>;
  scopeRevision: string;
  sessionRevision: string;
  needsRead: boolean;
  uncertain?: boolean;
  onRead: () => void;
  onStale: () => void;
  onRevokeStart?: () => void;
  onAccessError: (error: InventoryError) => void;
};

export function handleLoginResult(result: MyLoginsResult, signal: AbortSignal, onAccessError: Props["onAccessError"]) {
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
    onAccessError(result.error);
    return null;
  }
  return signal.aborted ? null : result;
}

export function MyLogins({
  read, scopeRevision, sessionRevision, needsRead, uncertain = false, onRead, onStale, onRevokeStart, onAccessError,
}: Props) {
  const en = useWorkspaceLanguage() === "en";
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const revoke = useRef<HTMLButtonElement>(null);
  const restoreRevokeFocus = useRef(false);
  const request = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<MyLoginsPage | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const showUncertain = uncertain && !busy;

  useLayoutEffect(() => () => request.current?.abort(), []);

  useLayoutEffect(() => {
    if (confirming && panel.current) {
      panel.current.scrollTop = panel.current.scrollHeight;
      cancel.current?.focus({ preventScroll: true });
    } else if (restoreRevokeFocus.current) {
      restoreRevokeFocus.current = false;
      revoke.current?.focus();
    }
  }, [confirming]);

  const toggle = () => {
    if (open) {
      request.current?.abort();
      request.current = null;
      setBusy(false);
      setPage(null);
      setConfirming(false);
      setNotice(null);
    }
    setOpen(!open);
  };

  const load = async (expected: MyLoginsPage | null) => {
    if (!open || request.current || (expected && (!confirming || expected.otherCount === 0))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setConfirming(false);
    setPage(null);
    setNotice(null);
    try {
      if (expected) onRevokeStart?.();
      const response = await read(expected, { scopeRevision, sessionRevision, signal });
      const result = handleLoginResult(response, signal, onAccessError);
      if (!result) return;
      if (result.ok) {
        setPage(result.data);
        onRead();
        if (expected) setNotice({ kind: "revoked", count: result.data.revokedCount });
      } else if (result.error.status === 409) {
        onStale();
      } else {
        setNotice({ kind: "retry", expected: expected !== null });
      }
    } catch {
      if (!signal.aborted) setNotice({ kind: "retry", expected: expected !== null });
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  };

  const retryText = (expected: boolean) => en
    ? (expected ? "Could not confirm the sign-out result. Please refresh." : "Could not load the result. Please refresh.")
    : (expected ? "종료 결과를 확인할 수 없습니다. 다시 조회하세요." : "조회 결과를 확인할 수 없습니다. 다시 조회하세요.");
  const noticeText = (item: Notice) => item.kind === "revoked"
    ? (en ? `Signed out ${item.count} other sign-in${item.count === 1 ? "" : "s"}.` : `다른 로그인 ${item.count}개를 종료했습니다.`)
    : retryText(item.expected);
  const other = en ? `other sign-in${page?.otherCount === 1 ? "" : "s"}` : "다른 로그인";

  return <div ref={panel} className="rete-my-logins">
    <div className="rete-ms-actions">
      <button type="button" data-testid="my-logins-toggle" aria-expanded={open}
        aria-controls={panelId} onClick={toggle}>{en ? "My Logins" : "내 로그인"}</button>
    </div>
    {showUncertain && <p data-testid="my-logins-uncertain" role="status">
      {open
        ? (en
          ? "Could not confirm the sign-out result. Refresh to check your current sign-in status."
          : "종료 결과를 확인할 수 없습니다. 현재 로그인 상태를 다시 조회하세요.")
        : (en
          ? "Could not confirm the sign-out result. Open My Logins and refresh to check your current sign-in status."
          : "종료 결과를 확인할 수 없습니다. 내 로그인을 열고 현재 로그인 상태를 다시 조회하세요.")}
    </p>}
    {!open && needsRead && !showUncertain &&
      <p role="status">{en
        ? "Your sign-in state has changed. Open My Logins and refresh."
        : "로그인 상태가 바뀌었습니다. 내 로그인을 열고 다시 조회하세요."}</p>}
    <section id={panelId} aria-label={en ? "My Logins" : "내 로그인"} hidden={!open}>
      {open && (confirming && page ? <div role="group" aria-label={en ? "Confirm signing out other sign-ins" : "다른 로그인 종료 확인"}>
        <p id={`${panelId}-question`}>{en
          ? <>Sign out only <span data-testid="my-logins-count">{page.otherCount}</span> {other} for the same account on this organization console?</>
          : <>이 조직 콘솔에서 같은 계정의 {other} <span data-testid="my-logins-count">{page.otherCount}개</span>만 종료할까요?</>}</p>
        <div className="rete-ms-actions">
          <button type="button" data-testid="my-logins-confirm" onClick={() => void load(page)}>{en ? "Confirm sign-out" : "종료 확인"}</button>
          <button ref={cancel} type="button" data-testid="my-logins-cancel" aria-describedby={`${panelId}-question`}
            onClick={() => {
              restoreRevokeFocus.current = true;
              setConfirming(false);
            }}>{en ? "Cancel" : "취소"}</button>
        </div>
      </div> : <>
        <p>{en
          ? "Signs out only other sign-ins for the same account on this organization console. The current sign-in and tabs sharing it, other accounts, external sign-ins, device authentication, remote control, and private mode are kept."
          : "이 조직 콘솔에서 같은 계정의 다른 로그인만 종료합니다. 현재 로그인과 이를 공유하는 탭, 다른 계정, 외부 로그인, 기기 인증, 원격 제어 및 개인 모드는 유지됩니다."}</p>
        <div className="rete-ms-actions">
          <button type="button" data-testid="my-logins-refresh" disabled={busy}
            onClick={() => void load(null)}>{page || notice || needsRead || uncertain
              ? (en ? "Refresh" : "다시 조회")
              : (en ? "Check" : "조회")}</button>
        </div>
        {!showUncertain && (busy || notice || (needsRead && !page)) && <p role="status">
          {busy
            ? (en ? "Working..." : "처리 중입니다.")
            : notice
              ? noticeText(notice)
              : (en ? "Your sign-in state has changed. Please refresh." : "로그인 상태가 바뀌었습니다. 다시 조회하세요.")}
        </p>}
        {page && <>
          <dl>
            <dt>{en ? "Current sign-in started" : "현재 로그인 시작"}</dt>
            <dd><time dateTime={page.startedAt}>{kst.format(new Date(page.startedAt))} KST</time></dd>
            <dt>{en ? "Other sign-ins" : "다른 로그인"}</dt>
            <dd data-testid="my-logins-count">{page.otherCount}{!en && "개"}</dd>
            <dt>{en ? "Most recent other sign-in started" : "가장 최근 다른 로그인 시작"}</dt>
            <dd>{page.latestOtherAt
              ? <time dateTime={page.latestOtherAt}>{kst.format(new Date(page.latestOtherAt))} KST</time>
              : (en ? "None" : "없음")}</dd>
          </dl>
          {page.otherCount > 0 && <div className="rete-ms-actions">
            <button ref={revoke} type="button" data-testid="my-logins-revoke"
              onClick={() => setConfirming(true)}>{en ? "Sign out other sign-ins" : "다른 로그인 종료"}</button>
          </div>}
        </>}
      </>)}
    </section>
  </div>;
}
