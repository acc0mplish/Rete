import { useId, useLayoutEffect, useRef, useState } from "react";
import type { TailscaleResult } from "../lib/api";
import type { Lang } from "../lib/i18n";
import { tailscaleDraftAddress, tailscalePortForDraft } from "../lib/tailscale-address";
import { sanitizeTailscaleResult } from "../lib/tailscale";
import "./tailscalePicker.css";

const messages = {
  en: {
    open: "Find Tailscale devices",
    loading: "Looking up Tailscale devices…",
    empty: "No Tailscale devices found.",
    truncated: "Only some devices are shown. You can also enter the address manually.",
    unavailable: "Tailscale is unavailable on this device.",
    signedOut: "Tailscale is signed out. Sign in from the Tailscale app.",
    timeout: "Tailscale lookup timed out.",
    invalid: "Could not read the Tailscale device list.",
    busy: "A Tailscale lookup is already running. Try again shortly.",
    device: "Tailscale address",
    choose: "Select an address",
    port: "UDP port",
    invalidPort: "Enter a port from 1 to 65535.",
    apply: "Use address",
    cancel: "Cancel",
  },
  ko: {
    open: "Tailscale 기기 찾기",
    loading: "Tailscale 기기를 찾는 중…",
    empty: "Tailscale 기기를 찾지 못했습니다.",
    truncated: "일부 기기만 표시됩니다. 주소를 직접 입력할 수도 있습니다.",
    unavailable: "이 기기에서 Tailscale을 사용할 수 없습니다.",
    signedOut: "Tailscale에서 로그아웃된 상태입니다. Tailscale 앱에서 로그인하세요.",
    timeout: "Tailscale 기기 조회 시간이 초과되었습니다.",
    invalid: "Tailscale 기기 목록을 읽을 수 없습니다.",
    busy: "이미 Tailscale 기기 조회 중입니다. 잠시 후 다시 시도하세요.",
    device: "Tailscale 주소",
    choose: "주소 선택",
    port: "UDP 포트",
    invalidPort: "1~65535 사이의 포트를 입력하세요.",
    apply: "주소 사용",
    cancel: "취소",
  },
};

export function TailscalePicker({ address, lang, lookup, onApply }: {
  address: string;
  lang: Lang;
  lookup: () => Promise<TailscaleResult>;
  onApply: (address: string) => void;
}) {
  const id = useId();
  const copy = messages[lang];
  const opener = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<TailscaleResult | "loading" | null>(null);
  const [host, setHost] = useState("");
  const [port, setPort] = useState(() => tailscalePortForDraft(address));

  useLayoutEffect(() => () => request.current?.abort(), []);

  async function open() {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setResult("loading");
    try {
      const response = await lookup();
      if (!current.signal.aborted) setResult(sanitizeTailscaleResult(response));
    } catch {
      if (!current.signal.aborted) setResult({ status: "invalid" });
    }
  }

  function close() {
    request.current?.abort();
    request.current = null;
    setResult(null);
    setHost("");
    setPort(tailscalePortForDraft(address));
    opener.current?.focus();
  }

  const peers = result && result !== "loading" && result.status === "ok" ? result : null;
  const hosts = new Set<string>();
  for (const peer of peers?.peers ?? []) {
    for (const candidate of [peer.dnsName, peer.ipv4, peer.ipv6]) {
      if (candidate) hosts.add(candidate);
    }
  }
  const preview = host && hosts.has(host) ? tailscaleDraftAddress(host, port) : null;
  const portInvalid = tailscaleDraftAddress(host || "device", port) === null;
  const status = result === "loading" ? copy.loading
    : result === null ? ""
    : result.status !== "ok" ? copy[result.status]
    : [hosts.size === 0 ? copy.empty : "", result.truncated ? copy.truncated : ""].filter(Boolean).join(" ");

  return (
    <div className="tailscale-picker" onKeyDown={(event) => {
      if (event.key === "Escape" && result !== null) {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
      }
    }}>
      <button ref={opener} type="button" className="ghost-btn small"
        data-testid="tailscale-open" aria-expanded={result !== null}
        onClick={() => result === null ? void open() : close()}>
        {copy.open}
      </button>
      <div className="field-hint" role="status">{status}</div>
      {result !== null && (
        <div className="tailscale-picker-fields">
          {hosts.size > 0 && <>
            <label className="field-label" htmlFor={`${id}-host`}>{copy.device}</label>
            <select id={`${id}-host`} className="text-input mono" data-testid="tailscale-host"
              value={host} onChange={(event) => setHost(event.target.value)}>
              <option value="">{copy.choose}</option>
              {[...hosts].map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
            </select>
            <label className="field-label" htmlFor={`${id}-port`}>{copy.port}</label>
            <input id={`${id}-port`} className="text-input mono" data-testid="tailscale-port"
              value={port} onChange={(event) => setPort(event.target.value)}
              inputMode="numeric" autoComplete="off" maxLength={512} aria-invalid={portInvalid}
              aria-describedby={portInvalid ? `${id}-port-error` : undefined} />
            {portInvalid && <div className="field-error" id={`${id}-port-error`}>{copy.invalidPort}</div>}
            {preview && <code data-testid="tailscale-preview">{preview}</code>}
          </>}
          <div className="tailscale-picker-actions">
            {hosts.size > 0 && <button type="button" className="ghost-btn small" disabled={!preview}
              data-testid="tailscale-apply" onClick={() => {
                if (!preview) return;
                close();
                onApply(preview);
              }}>
              {copy.apply}
            </button>}
            <button type="button" className="ghost-btn small" data-testid="tailscale-cancel" onClick={close}>
              {copy.cancel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
