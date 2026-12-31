import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  canManageVaultPolicy, confirmsVaultPolicySave, createVaultPolicyTransport, readVaultPolicyResponse,
  sameVaultPolicySession, sortVaultPolicyAudit, VAULT_POLICY_FILENAME, VAULT_POLICY_MANAGED_PATH,
  vaultPolicyDocument, vaultPolicyFailureStatus, vaultPolicySessionKey,
  type VaultPolicyAuditEntry, type VaultPolicySaveCommand, type VaultPolicyState,
  type VaultPolicyTransport,
} from "../../../../management/workspace/vault-policy.ts";
import type { ManagementSession } from "../contracts.ts";
import "./vaultPolicy.css";

type Status = "loading" | "ready" | "saving" | "saved" | "expired" | "conflict" | "login" | "denied" | "unavailable";
type Draft = { onePassword: boolean; bitwarden: boolean };
type PanelState = { status: Status; snapshot?: VaultPolicyState; draft?: Draft };

const statusText: Record<Status, string> = {
  loading: "보관함 정책을 불러오는 중입니다.",
  ready: "",
  saving: "저장 중입니다.",
  saved: "변경 사항을 저장했습니다.",
  expired: "보관함 정책 정보가 만료되었습니다. 다시 불러오세요.",
  conflict: "정책 개정이 변경되었습니다. 다시 불러온 뒤 저장하세요.",
  login: "세션이 만료되었습니다. 다시 로그인하세요.",
  denied: "보관함 정책에 접근할 권한이 없습니다.",
  unavailable: "보관함 정책을 불러올 수 없습니다.",
};

function draftOf(snapshot: VaultPolicyState): Draft {
  return { onePassword: snapshot.policy.onePassword, bitwarden: snapshot.policy.bitwarden };
}

function useVaultPolicy(transport: VaultPolicyTransport, session: ManagementSession, onEnded: () => void) {
  const [state, setState] = useState<PanelState>({ status: "loading" });
  const [reloadCount, setReloadCount] = useState(0);
  const active = useRef<AbortController | null>(null);
  const current = useRef<PanelState | null>(null);
  const sessionRef = useRef(session);
  const ended = useRef(false);
  const onEndedRef = useRef(onEnded);
  sessionRef.current = session;
  onEndedRef.current = onEnded;

  function publish(next: PanelState) {
    current.current = next;
    setState(next);
  }

  function expire() {
    if (ended.current) return;
    ended.current = true;
    onEndedRef.current();
  }

  function currentSession(expected: ManagementSession): boolean {
    return sameVaultPolicySession(sessionRef.current, expected) && canManageVaultPolicy(sessionRef.current);
  }

  useLayoutEffect(() => {
    const request = new AbortController();
    active.current = request;
    publish({ status: "loading" });
    void (async () => {
      try {
        const raw = await transport.read(request.signal);
        if (request.signal.aborted || active.current !== request || !currentSession(session)) return;
        const snapshot = readVaultPolicyResponse(raw);
        if (snapshot) publish({ status: "ready", snapshot, draft: draftOf(snapshot) });
        else publish({ status: "unavailable" });
      } catch (error) {
        if (request.signal.aborted || active.current !== request || !currentSession(session)) return;
        const status = vaultPolicyFailureStatus(error);
        publish({ status });
        if (status === "login" || status === "denied") expire();
      } finally {
        if (active.current === request) active.current = null;
      }
    })();
    return () => {
      request.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [transport, session, reloadCount]);

  function reload() {
    if (active.current || current.current !== state || state.status === "loading" ||
        state.status === "saving" || state.status === "login" || state.status === "denied") return;
    publish({ status: "loading" });
    setReloadCount(count => count + 1);
  }

  function updateDraft(next: Draft) {
    if (active.current || current.current !== state || !state.snapshot || !state.draft ||
        (state.status !== "ready" && state.status !== "saved") || !currentSession(session)) return;
    publish({ ...state, status: state.status === "saved" ? "ready" : state.status, draft: next });
  }

  function isCurrent(): boolean {
    return current.current === state && currentSession(session);
  }

  async function save() {
    const snapshot = state.snapshot;
    const draft = state.draft;
    if (!snapshot || !draft || active.current || current.current !== state ||
        (state.status !== "ready" && state.status !== "saved") || !currentSession(session)) return;
    if (draft.onePassword === snapshot.policy.onePassword &&
        draft.bitwarden === snapshot.policy.bitwarden) return;
    const command: VaultPolicySaveCommand = Object.freeze({
      action: "save",
      revision: snapshot.policy.revision,
      onePassword: draft.onePassword,
      bitwarden: draft.bitwarden,
    });
    const request = new AbortController();
    active.current = request;
    publish({ status: "saving", snapshot, draft });
    try {
      const raw = await transport.save(command, request.signal);
      if (request.signal.aborted || active.current !== request || !currentSession(session)) return;
      const updated = readVaultPolicyResponse(raw);
      if (updated && confirmsVaultPolicySave(updated, command)) {
        publish({ status: "saved", snapshot: updated, draft: draftOf(updated) });
      } else {
        publish({ status: "unavailable" });
      }
    } catch (error) {
      if (request.signal.aborted || active.current !== request || !currentSession(session)) return;
      const status = vaultPolicyFailureStatus(error);
      publish({ status });
      if (status === "login" || status === "denied") expire();
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  return { state, reload, updateDraft, save, isCurrent };
}

function History({ audit }: { audit: readonly VaultPolicyAuditEntry[] }) {
  const heading = useId();
  const rows = sortVaultPolicyAudit(audit);
  return <section className="org-vault-policy__history" data-testid="vault-policy-history" aria-labelledby={heading}>
    <h3 id={heading}>변경 기록</h3>
    {rows.length === 0 ? <p className="org-vault-policy__empty">변경 기록이 없습니다.</p> :
      <ul className="org-vault-policy__audit">
        {rows.map(entry => <li key={entry.revision} data-testid={`vault-policy-audit-${entry.revision}`}>
          <div className="org-vault-policy__audit-meta">
            <strong>개정 {entry.revision}</strong>
            <span>{entry.actor}</span>
          </div>
          <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toISOString()}</time>
          <span>1Password {entry.onePassword ? "허용" : "사용 안 함"} · Bitwarden {entry.bitwarden ? "허용" : "사용 안 함"}</span>
        </li>)}
      </ul>}
  </section>;
}

function ConnectedPanel({ session, onEnded }: { session: ManagementSession; onEnded: () => void }) {
  const transport = useMemo(() => createVaultPolicyTransport(session.scopeRevision), [session.scopeRevision]);
  const { state, reload, updateDraft, save, isCurrent } = useVaultPolicy(transport, session, onEnded);
  const heading = useId();
  const deployHeading = useId();
  const busy = state.status === "loading" || state.status === "saving";
  const snapshot = state.snapshot;
  const draft = state.draft;
  const policy = snapshot?.policy;
  const canEdit = !busy && policy !== undefined && (state.status === "ready" || state.status === "saved");
  const changed = policy !== undefined && draft !== undefined &&
    (draft.onePassword !== policy.onePassword || draft.bitwarden !== policy.bitwarden);
  const retryable = state.status === "conflict" || state.status === "unavailable" || state.status === "expired";
  const canReload = state.status !== "loading" && state.status !== "saving" &&
    state.status !== "login" && state.status !== "denied";

  function download() {
    if (!snapshot || changed || !isCurrent() ||
        (state.status !== "ready" && state.status !== "saved")) return;
    const link = document.createElement("a");
    try {
      const url = URL.createObjectURL(new Blob([vaultPolicyDocument(snapshot.policy)], { type: "application/json" }));
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      link.href = url;
      link.download = VAULT_POLICY_FILENAME;
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
    }
  }

  return <section className="org-vault-policy" data-testid="vault-policy-panel" lang="ko" aria-labelledby={heading}>
    <header className="org-vault-policy__header">
      <h2 id={heading}>보관함 정책</h2>
      <button type="button" className="org-vault-policy__button" data-testid="vault-policy-reload"
        onClick={reload} disabled={!canReload}>다시 불러오기</button>
    </header>
    <p className="org-vault-policy__status" data-testid="vault-policy-status" data-state={state.status}
      role="status" aria-live="polite">{statusText[state.status]}</p>
    {retryable && <div className="org-vault-policy__actions">
      <button type="button" className="org-vault-policy__button" data-testid="vault-policy-retry"
        onClick={reload} disabled={busy}>다시 시도</button>
    </div>}
    {snapshot && policy && draft && <>
      <div className="org-vault-policy__summary">
        <strong>현재 정책 · 개정 {policy.revision}</strong>
        <span>버전 {policy.version}</span>
      </div>
      <fieldset className="org-vault-policy__providers" disabled={!canEdit}>
        <legend>허용할 보관함</legend>
        <label className="org-vault-policy__toggle">
          <input type="checkbox" data-testid="vault-policy-onepassword" checked={draft.onePassword}
            onChange={event => updateDraft({ ...draft, onePassword: event.target.checked })} />
          <span>1Password</span>
          <span>{draft.onePassword ? "허용" : "사용 안 함"}</span>
        </label>
        <label className="org-vault-policy__toggle">
          <input type="checkbox" data-testid="vault-policy-bitwarden" checked={draft.bitwarden}
            onChange={event => updateDraft({ ...draft, bitwarden: event.target.checked })} />
          <span>Bitwarden</span>
          <span>{draft.bitwarden ? "허용" : "사용 안 함"}</span>
        </label>
      </fieldset>
      <div className="org-vault-policy__actions">
        <button type="button" className="org-vault-policy__button" data-testid="vault-policy-save"
          disabled={!canEdit || !changed} onClick={() => void save()}>정책 저장</button>
        <button type="button" className="org-vault-policy__button" data-testid="vault-policy-download"
          disabled={changed || (state.status !== "ready" && state.status !== "saved")}
          onClick={download}>정책 JSON 다운로드</button>
      </div>
      <History audit={snapshot.audit} />
    </>}
    <section className="org-vault-policy__deploy" aria-labelledby={deployHeading}>
      <h3 id={deployHeading}>수동 배포 안내</h3>
      <p>관리자가 내려받은 파일을 macOS의 다음 경로에 설치하세요.</p>
      <p><code>{VAULT_POLICY_MANAGED_PATH}</code></p>
      <p>배포할 파일은 심볼릭 링크가 아닌 일반 파일이어야 하며 <code>root</code> 소유여야 합니다.
        그룹 및 다른 사용자 쓰기 권한이 없어야 하며, <code>0644</code> 권한을 권장합니다.</p>
      <p>다운로드만으로 기기 정책이 변경되지는 않습니다.</p>
    </section>
  </section>;
}

export function VaultPolicyPanel({ session, onEnded }: {
  session: ManagementSession; onEnded: () => void;
}) {
  if (!canManageVaultPolicy(session)) return null;
  return <ConnectedPanel key={vaultPolicySessionKey(session)} session={session} onEnded={onEnded} />;
}
