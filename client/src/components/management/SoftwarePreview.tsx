import { type ReactElement, useCallback, useId, useMemo, useState } from "react";
import {
  createSoftwarePreviewReader, fixtureDevice, fixtureProduct, fixtureScopeRevision, type SoftwarePreviewError,
} from "../../../management/softwarePreviewReader.ts";
import type { SoftwareSnapshot } from "../../../management/softwareInventory.ts";
import type { InventoryError, InventoryResult, ScopeRevision } from "./contracts.ts";
import type { PatchPostureResult } from "../../../management/patchPosture.ts";
import { SoftwareInventory } from "./SoftwareInventory.tsx";
import { useLoad } from "./useLoad.ts";
import "./softwarePreview.css";

const copy = {
  ko: {
    title: "합성 소프트웨어 자산 및 패치 준수 미리보기", open: "합성 자산 조회 열기", close: "합성 자산 조회 닫기",
    product: "패치 확인 제품", posture: "패치 준수 조회", select: "제품 선택", loading: "패치 준수 확인 중입니다.",
    failed: "패치 준수를 확인할 수 없습니다.", unavailable: "합성 미리보기를 사용할 수 없습니다.",
    verification: "패치 검증 실패",
    "approved-version": "준수 · 승인된 버전",
    "version-not-approved": "미준수 · 승인되지 않은 버전",
    "not-allowed": "미지원 · 제품 보고가 허용되지 않음",
    "baseline-unapproved": "미확인 · 승인 기준 없음",
    "not-reported": "수집 전 · 제품 보고 없음",
    "invalid-report": "미확인 · 보고 검증 실패",
    "generation-mismatch": "미확인 · 등록 세대 불일치",
    "stale-report": "지연 · 보고 만료",
  },
  en: {
    title: "Synthetic software and patch compliance preview", open: "Open synthetic inventory",
    close: "Close synthetic inventory", product: "Patch product", posture: "Read patch compliance",
    select: "Select product", loading: "Checking patch compliance.",
    failed: "Patch compliance could not be checked.", unavailable: "Synthetic preview unavailable.",
    verification: "Patch verification failed",
    "approved-version": "Compliant · approved version",
    "version-not-approved": "Noncompliant · version is unapproved",
    "not-allowed": "Unsupported · product reporting disallowed",
    "baseline-unapproved": "Unknown · approved baseline unavailable",
    "not-reported": "Not collected · no product report",
    "invalid-report": "Unknown · report verification failed",
    "generation-mismatch": "Unknown · enrollment generation mismatch",
    "stale-report": "Delayed · report expired",
  },
};

type Reader = ReturnType<typeof createSoftwarePreviewReader>;
type Labels = typeof copy[keyof typeof copy];
type Props = {
  scopeRevision: ScopeRevision;
  sessionRevision: string;
  onAccessError: (error: InventoryError) => void;
  onRefresh: () => void;
};

const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function PatchPreview({ deviceId, snapshot, read, labels }: {
  deviceId: string;
  snapshot?: SoftwareSnapshot;
  read: Reader["posture"];
  labels: Labels;
}) {
  const [productId, setProductId] = useState("");
  const [attempt, setAttempt] = useState(0);
  const load = useCallback(async (signal: AbortSignal): Promise<InventoryResult<PatchPostureResult>> => {
    const result = await read(deviceId, productId, signal);
    const installed = snapshot?.software.find(item => item.productId === productId);
    if (result.status !== "unknown" &&
        (!snapshot || result.version !== installed?.version || result.observedAt !== snapshot.observedAt)) return unavailable;
    return { ok: true, data: result };
  }, [deviceId, productId, read, snapshot]);
  const state = useLoad(String(attempt), attempt > 0 ? load : null);
  const products = snapshot?.software.map(item => item.productId) ?? [fixtureProduct];
  return <div className="software-preview-patch">
    <label>{labels.product}
      <select value={productId} onChange={event => { setAttempt(0); setProductId(event.target.value); }}>
        <option value="">{labels.select}</option>
        {products.map(product => <option key={product} value={product}>{product}</option>)}
      </select>
    </label>
    <button type="button" className="org-button" data-testid="software-posture-open" disabled={!productId}
      onClick={() => setAttempt(value => value + 1)}>{labels.posture}</button>
    {attempt > 0 && <div role="status" aria-atomic="true" data-testid="software-posture-status">
      {state.kind === "ready" ? <p>{labels[state.data.reason]}{state.data.version && ` · ${state.data.version}`}{state.data.failure && ` · ${labels.verification}`}</p>
        : <p>{state.kind === "loading" ? labels.loading : labels.failed}</p>}
    </div>}
  </div>;
}

export const SoftwarePreview: ((props: Props) => ReactElement) | null = function SoftwarePreview({
  scopeRevision, sessionRevision, onAccessError, onRefresh,
}) {
  const [open, setOpen] = useState(false);
  const [invalidated, setInvalidated] = useState(false);
  const heading = useId();
  const content = useId();
  const locale = /^ko(?:-|$)/i.test(navigator.language) ? "ko" : "en";
  const labels = copy[locale];
  const invalidate = useCallback((error: SoftwarePreviewError) => {
    setOpen(false);
    setInvalidated(true);
    if (error.status === 401 || error.status === 403) onAccessError(error);
    if (error.status === 409) onRefresh();
  }, [onAccessError, onRefresh]);
  const reader = useMemo(() => createSoftwarePreviewReader(scopeRevision, sessionRevision, invalidate),
    [scopeRevision, sessionRevision, invalidate]);

  return <section className="software-preview org-card" aria-labelledby={heading} lang={locale}>
    <h2 id={heading}>{labels.title}</h2>
    {invalidated ? <p role="status">{labels.unavailable}</p> :
      <button type="button" className="org-button" data-testid="software-preview-open" aria-expanded={open}
        aria-controls={content} onClick={() => setOpen(value => !value)}>{open ? labels.close : labels.open}</button>}
    <div id={content} hidden={!open}>
      {open && <SoftwareInventory locale={locale} scopeKey={scopeRevision} scopeRevision={fixtureScopeRevision}
        reader={reader.inventory} renderRejected={id => id === "fixture-rejected" &&
          <PatchPreview key={id} deviceId={id} read={reader.posture} labels={labels} />}
        renderSnapshot={snapshot => [fixtureDevice, "fixture-failed"].includes(snapshot.deviceId) &&
          snapshot.software.some(item => item.productId === fixtureProduct) &&
          <PatchPreview key={snapshot.deviceId} deviceId={snapshot.deviceId} snapshot={snapshot} read={reader.posture} labels={labels} />} />}
    </div>
  </section>;
};
