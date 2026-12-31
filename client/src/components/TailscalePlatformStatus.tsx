import { useEffect, useRef, useState } from "react";
import type { TailscaleResult } from "../lib/api";
import type { Lang } from "../lib/i18n";
import { sanitizeTailscaleResult } from "../lib/tailscale";

const messages = {
  en: {
    title: "Tailscale status",
    hint: "To sign in or change accounts, use the Tailscale app or tray menu on this computer, then refresh.",
    idle: "Status has not been checked yet.",
    check: "Check status",
    refresh: "Refresh",
    checking: "Checking Tailscale status…",
    connected: (n: number) => `Connected. ${n} Tailscale ${n === 1 ? "peer is" : "peers are"} available.`,
    signedOut: "Signed out of Tailscale. Sign in with the Tailscale app or tray menu, then refresh.",
    unavailable: "Tailscale is unavailable. Install Tailscale or start the Tailscale app on this computer, then refresh.",
    timeout: "Tailscale status check timed out. Try again.",
    invalid: "Could not read Tailscale status. Try again.",
    busy: "A Tailscale status check is already running. Try again shortly.",
  },
  ko: {
    title: "Tailscale 상태",
    hint: "로그인하거나 계정을 변경하려면 이 컴퓨터의 Tailscale 앱이나 트레이 메뉴를 사용한 뒤 다시 조회하세요.",
    idle: "아직 상태를 확인하지 않았습니다.",
    check: "상태 확인",
    refresh: "다시 조회",
    checking: "Tailscale 상태를 확인하는 중…",
    connected: (n: number) => `연결됨. 사용할 수 있는 Tailscale 피어 ${n}개.`,
    signedOut: "Tailscale에서 로그아웃되었습니다. Tailscale 앱이나 트레이 메뉴에서 로그인한 뒤 다시 조회하세요.",
    unavailable: "Tailscale을 사용할 수 없습니다. Tailscale을 설치하거나 이 컴퓨터에서 Tailscale 앱을 시작한 뒤 다시 조회하세요.",
    timeout: "Tailscale 상태 확인 시간이 초과되었습니다. 다시 시도하세요.",
    invalid: "Tailscale 상태를 읽을 수 없습니다. 다시 시도하세요.",
    busy: "이미 Tailscale 상태를 확인 중입니다. 잠시 후 다시 시도하세요.",
  },
};

export function TailscalePlatformStatus({ lang, lookup, onRefreshed }: {
  lang: Lang;
  lookup: () => Promise<TailscaleResult>;
  onRefreshed?: () => void;
}) {
  const copy = messages[lang];
  const seq = useRef(0);
  const running = useRef(false);
  const [result, setResult] = useState<TailscaleResult | "loading" | null>(null);
  useEffect(() => () => {
    seq.current += 1;
    running.current = false;
  }, []);
  async function check() {
    if (running.current) return;
    running.current = true;
    const token = ++seq.current;
    setResult("loading");
    try {
      const next = sanitizeTailscaleResult(await lookup());
      if (seq.current !== token) return;
      setResult(next);
      if (next.status === "ok" || next.status === "signedOut") onRefreshed?.();
    } catch {
      if (seq.current === token) setResult({ status: "invalid" });
    } finally {
      if (seq.current === token) running.current = false;
    }
  }
  const status = result === "loading" ? "loading" : result?.status ?? "idle";
  const count = result && result !== "loading" && result.status === "ok" && Array.isArray(result.peers) ? result.peers.length : 0;
  const text = result === "loading" ? copy.checking
    : result === null ? copy.idle
    : result.status === "ok" ? copy.connected(count)
    : result.status === "signedOut" ? copy.signedOut
    : result.status === "unavailable" ? copy.unavailable
    : result.status === "timeout" ? copy.timeout
    : result.status === "busy" ? copy.busy
    : copy.invalid;
  return (
    <section className="group" data-testid="tailscale-platform-status" data-status={status}>
      <div className="rows"><div className="row">
        <div className="row-text">
          <div className="row-title">{copy.title}</div>
          <div className="row-desc" role="status" aria-live="polite" data-testid="tailscale-platform-result">{text}</div>
          <div className="row-desc">{copy.hint}</div>
        </div>
        <div className="row-control">
          <button type="button" className="ghost-btn small" data-testid="tailscale-platform-refresh"
            disabled={result === "loading"} aria-busy={result === "loading"} onClick={() => void check()}>
            {result === "loading" && <span className="spinner tiny" aria-hidden />}{result === null ? copy.check : copy.refresh}
          </button>
        </div>
      </div></div>
    </section>
  );
}
