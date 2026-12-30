import { useEffect, useRef, useState } from "react";
import "./tailscaleAccounts.css";
type Profile = { id: string; account: string; tailnet: string; nickname: string; selected: boolean };
type Pending = "load" | "switch" | "add" | null;
type Confirm = { kind: "switch"; id: string; account: string } | { kind: "add" };
async function call<T>(cmd: string, args?: Record<string, unknown>) {
  const { invoke } = await import("@tauri-apps/api/core");
  return args ? invoke<T>(cmd, args) : invoke<T>(cmd);
}
const TEXT = {
  ko: {
    title: "Tailscale 계정", refresh: "새로고침", add: "계정 추가 로그인", loading: "불러오는 중…", retry: "다시 시도", confirm: "확인", cancel: "취소", working: "처리 중…",
    selected: "사용 중", switch: "전환", empty: "로그인된 Tailscale 계정이 없습니다.", loadError: "계정 목록을 불러오지 못했습니다.",
    switched: "계정을 전환했습니다.", added: "로그인 절차가 끝났습니다. 사용 중인 계정을 확인하세요.", switching: "계정을 전환하는 중…", adding: "계정을 추가하는 중…",
    mutError: "계정 변경에 실패했습니다. 목록을 새로고침해 주세요.", confirmAdd: (account?: string) => account ? `현재 ${account} 계정에서 새 계정을 추가할까요?` : "새 계정을 추가할까요?",
    confirmSwitch: (account: string) => `${account} 계정으로 전환할까요?`, warn: "Tailscale 연결이 바뀌면 이 Mac의 진행 중인 세션이 중단될 수 있습니다.",
  },
  en: {
    title: "Tailscale accounts", refresh: "Refresh", add: "Add account", loading: "Loading…", retry: "Retry", confirm: "Confirm", cancel: "Cancel", working: "Working…",
    selected: "Selected", switch: "Switch", empty: "No signed-in Tailscale accounts.", loadError: "Could not load accounts.",
    switched: "Account switched.", added: "Sign-in finished. Check which account is in use.", switching: "Switching account…", adding: "Adding account…",
    mutError: "Changing accounts failed. Refresh the list and try again.", confirmAdd: (account?: string) => account ? `Add a new account while ${account} is selected?` : "Add a new account?",
    confirmSwitch: (account: string) => `Switch to ${account}?`, warn: "Changing the Tailscale connection on this Mac may interrupt ongoing sessions.",
  },
};
export function TailscaleAccounts({ lang, onChanged }: { lang: "ko" | "en"; onChanged: () => void }) {
  const t = TEXT[lang];
  const [rows, setRows] = useState<Profile[]>([]);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<"load" | "mutate" | null>(null);
  const [notice, setNotice] = useState<"switched" | "added" | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const seq = useRef(0), inFlight = useRef(false), lastSelected = useRef<string | null | undefined>(undefined);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  function apply(next: Profile[], notify: boolean) {
    const selectedId = next.find((p) => p.selected)?.id ?? null;
    if (notify && lastSelected.current !== undefined && lastSelected.current !== selectedId) changed.current();
    lastSelected.current = selectedId;
    setRows(next);
  }
  async function load() {
    if (inFlight.current) return;
    inFlight.current = true;
    const token = ++seq.current;
    setPending("load"); setPhase("loading"); setError(null); setNotice(null); setConfirm(null);
    try {
      const next = await call<Profile[]>("tailscale_accounts");
      if (token !== seq.current) return;
      apply(next, true); setPhase("ready");
    } catch {
      if (token !== seq.current) return;
      setRows([]); setError("load"); setPhase("error");
    } finally {
      if (token === seq.current) { inFlight.current = false; setPending(null); }
    }
  }
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) void load(); });
    return () => { cancelled = true; seq.current++; inFlight.current = false; };
  }, []);
  async function runConfirm() {
    if (!confirm || inFlight.current) return;
    inFlight.current = true;
    const c = confirm, token = ++seq.current;
    setConfirm(null); setPending(c.kind); setNotice(null); setError(null); changed.current();
    try {
      const next = c.kind === "switch"
        ? await call<Profile[]>("tailscale_switch_account", { id: c.id })
        : await call<Profile[]>("tailscale_add_account");
      if (token !== seq.current) return;
      apply(next, false); setPhase("ready"); setNotice(c.kind === "switch" ? "switched" : "added");
    } catch {
      if (token !== seq.current) return;
      setRows([]); lastSelected.current = undefined; setError("mutate"); setPhase("error");
    } finally {
      if (token === seq.current) { changed.current(); inFlight.current = false; setPending(null); }
    }
  }
  const busy = pending !== null;
  const currentAccount = rows.find((p) => p.selected)?.account;
  const title = confirm && confirm.kind === "switch" ? t.confirmSwitch(confirm.account) : t.confirmAdd(currentAccount);
  return (
    <section className="ts-accounts" data-testid="tailscale-accounts">
      <header className="ts-head">
        <h2>{t.title}</h2>
        <div className="ts-actions">
          <button type="button" data-testid="ts-refresh" onClick={() => void load()} disabled={busy}>{pending === "load" ? t.loading : t.refresh}</button>
          <button type="button" className="ts-add" data-testid="ts-add" onClick={() => setConfirm({ kind: "add" })} disabled={busy}>{t.add}</button>
        </div>
      </header>
      {confirm && (
        <div className="ts-confirm" role="alertdialog" aria-label={title}>
          <p><strong>{title}</strong></p>
          <p>{t.warn}</p>
          <div className="ts-confirm-actions">
            <button type="button" className="ts-confirm-ok" data-testid="ts-confirm" onClick={(e) => { if (e.isTrusted) void runConfirm(); }} disabled={busy}>{busy ? t.working : t.confirm}</button>
            <button type="button" data-testid="ts-cancel" onClick={() => setConfirm(null)} disabled={busy}>{t.cancel}</button>
          </div>
        </div>
      )}
      {phase === "loading" && <p className="ts-status" role="status">{t.loading}</p>}
      {phase === "error" && (
        <div className="ts-status" role="alert">
          <p>{error === "mutate" ? t.mutError : t.loadError}</p>
          <button type="button" data-testid="ts-retry" onClick={() => void load()} disabled={busy}>{t.retry}</button>
        </div>
      )}
      {phase === "ready" && rows.length === 0 && <p className="ts-status" role="status">{t.empty}</p>}
      {phase === "ready" && rows.length > 0 && (
        <ul className="ts-list">
          {rows.map((p) => (
            <li key={p.id} aria-current={p.selected ? "true" : undefined}>
              <div><strong>{p.account}</strong><small>{[p.tailnet, p.nickname].filter(Boolean).join(" / ")}</small></div>
              {p.selected ? <span className="ts-badge">{t.selected}</span> : (
                <button type="button" data-testid="ts-switch" onClick={() => setConfirm({ kind: "switch", id: p.id, account: p.account })} disabled={busy}>{t.switch}</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(pending === "switch" || pending === "add") && <p className="ts-status" role="status">{pending === "switch" ? t.switching : t.adding}</p>}
      {notice && <p className="ts-success" role="status">{notice === "switched" ? t.switched : t.added}</p>}
    </section>
  );
}
