import { useLayoutEffect, useRef, useState } from "react";
import {
  AUDIT_PREVIEW_LIFETIME, exportAuditPreview, lastDayAuditQuery, loadAuditPreview,
} from "../../../management/auditPreview.ts";
import type { AuditPreview, AuditQuery } from "../../../management/auditPreview.ts";
import type { InventoryError, ScopeRevision } from "./contracts.ts";
import "./auditExport.css";

type Snapshot = Readonly<{ preview: AuditPreview; query: AuditQuery; started: number; tick: number }>;
type Status = { kind: "idle" | "loading" | "exporting" | "saved" } | { kind: "error"; text: string };

const fields = [
  ["source", "출처"], ["sequence", "순번"], ["receivedAt", "수신 시각 (ms)"],
  ["timestamp", "기록 시각"], ["event", "이벤트"], ["module", "모듈"], ["reason", "사유"],
] as const;
const EXPIRED = { kind: "error", text: "미리보기가 만료되었습니다. 다시 조회해 주세요." } as const;

function remaining({ started, tick }: Snapshot): number {
  const wallAge = Date.now() - started;
  return wallAge < 0 ? 0 : AUDIT_PREVIEW_LIFETIME - Math.max(wallAge, performance.now() - tick);
}

export function AuditExportPanel({ id, generation, route, scopeRevision, onAccessError }: {
  id: string;
  generation: number;
  route: string;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const active = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const approved = useRef<Snapshot | null>(null);
  const download = useRef<{ url: string; timer: number } | null>(null);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      pending.current?.abort();
      pending.current = null;
      approved.current = null;
      if (download.current) {
        window.clearTimeout(download.current.timer);
        URL.revokeObjectURL(download.current.url);
        download.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!snapshot) return;
    const timer = window.setTimeout(() => {
      approved.current = null;
      pending.current?.abort();
      pending.current = null;
      setSnapshot(null);
      setStatus(EXPIRED);
    }, remaining(snapshot));
    return () => window.clearTimeout(timer);
  }, [snapshot]);

  const current = () => active.current && window.location.hash === route;
  const finish = (request: AbortController) => {
    if (pending.current !== request) return false;
    pending.current = null;
    return current() && !request.signal.aborted;
  };
  const fail = (error: InventoryError, exporting: boolean) => {
    setStatus({ kind: "error", text: exporting
      ? "내보낼 수 없습니다. 미리보기부터 다시 조회해 주세요."
      : "감사 기록을 조회할 수 없습니다. 잠시 후 다시 시도해 주세요." });
    if (error.status === 401 || error.status === 403) onAccessError(error);
  };

  const load = async () => {
    if (!current() || pending.current) return;
    const started = Date.now();
    const tick = performance.now();
    const query = Object.freeze(lastDayAuditQuery(id, generation, started));
    const request = new AbortController();
    pending.current = request;
    approved.current = null;
    setSnapshot(null);
    setStatus({ kind: "loading" });
    const result = await loadAuditPreview(query, { scopeRevision, signal: request.signal });
    if (!finish(request)) return;
    if (!result.ok) return fail(result.error, false);
    const next = Object.freeze({ preview: result.data, query, started, tick });
    if (remaining(next) <= 0) {
      setStatus(EXPIRED);
      return;
    }
    approved.current = next;
    setSnapshot(next);
    setStatus({ kind: "idle" });
  };

  const save = async () => {
    if (!current() || pending.current || !snapshot || approved.current !== snapshot) return;
    approved.current = null;
    if (remaining(snapshot) <= 0) {
      setSnapshot(null);
      setStatus(EXPIRED);
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setStatus({ kind: "exporting" });
    const result = await exportAuditPreview(snapshot.preview, snapshot.query, { scopeRevision, signal: request.signal });
    if (!finish(request)) return;
    setSnapshot(null);
    if (!result.ok) return fail(result.error, true);
    if (remaining(snapshot) <= 0) {
      setStatus(EXPIRED);
      return;
    }

    const link = document.createElement("a");
    try {
      const url = URL.createObjectURL(new Blob([result.data], { type: "application/json" }));
      const timer = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        download.current = null;
      }, 0);
      download.current = { url, timer };
      link.href = url;
      link.download = "device-audit.json";
      document.body.append(link);
      link.click();
      setStatus({ kind: "saved" });
    } catch {
      fail({ status: 503, code: "unavailable" }, true);
    } finally {
      link.remove();
    }
  };

  const busy = status.kind === "loading" || status.kind === "exporting";
  return (
    <section className="org-card audit-export" aria-label="기기 감사 내보내기">
      <h2 className="org-card__title">기기 감사 내보내기</h2>
      <button className="org-button" type="button" data-testid="audit-preview-load" disabled={busy} onClick={load}>
        최근 24시간 미리보기
      </button>
      {status.kind === "error" && <p role="alert">{status.text}</p>}
      {busy && <p role="status">{status.kind === "loading" ? "감사 기록을 불러오는 중입니다." : "내보내기를 확인하는 중입니다."}</p>}
      {status.kind === "saved" && <p role="status">JSON 다운로드를 시작했습니다.</p>}
      {snapshot && <>
        <p role="status">{snapshot.preview.rows.length === 0 ? "감사 기록이 없습니다." : `감사 기록 ${snapshot.preview.rows.length}건`}</p>
        <ul data-testid="audit-preview-rows" className="audit-export-rows" aria-label="감사 기록 미리보기">
          {snapshot.preview.rows.map(row => <li key={row.sequence}>
            <dl>{fields.map(([field, label]) => <div key={field}>
              <dt>{label}</dt><dd>{row[field] === "" ? "없음" : row[field]}</dd>
            </div>)}</dl>
          </li>)}
        </ul>
        <button className="org-button" type="button" data-testid="audit-export-download" disabled={busy} onClick={save}>
          미리본 기록 JSON 다운로드
        </button>
      </>}
    </section>
  );
}
