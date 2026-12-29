import { useState } from "react";
import type { DeviceRecord, PolicyAction, PolicyModule } from "./contracts.ts";
import { reportedFeatureLabels } from "./FeatureHistory.tsx";
import { policyFeatureRows } from "./policyFeatures.ts";
import type { PolicyFeatureRow } from "./policyFeatures.ts";
import { PolicyReceiptTime } from "./PolicyHistory.tsx";
import { PolicyTransitionFilter, transitionLabels } from "./PolicyTransitionFilter.tsx";
import { policyDeltas } from "./policyTransitions.ts";
import type { TransitionKind } from "./policyTransitions.ts";
import "./policyFeatures.css";

const moduleLabels: Record<PolicyModule, string> = {
  terminal: "터미널",
  "clipboard.text-image": "텍스트·이미지 클립보드",
};

const actionLabels: Record<PolicyAction, string> = {
  allow: "허용",
  approval_required: "승인 필요",
  deny: "거부",
};

const kindLabels: Record<PolicyFeatureRow["kind"], string> = {
  review: "대조 필요",
  missing: "근거 부족",
  other: "기타 조합",
};

const deltaReasonLabels: Record<NonNullable<ReturnType<typeof policyDeltas>[number]["reason"]>, string> = {
  "no-previous": "조회 범위 내 직전 보고 없음",
  gap: "중간 순번 누락",
  clock: "수신 시각 대조 불가",
  "current-missing": "현재 보고 근거 부족",
  "previous-missing": "직전 보고 근거 부족",
};

type ModuleFilter = PolicyModule | "all";
type KindFilter = PolicyFeatureRow["kind"] | "all";
const reportedStatuses = ["available", "permission-required", "policy-blocked", "not-included"] as const;
type StatusFilter = (typeof reportedStatuses)[number] | "all" | "missing";

export function PolicyFeatures({ device }: { device: DeviceRecord }) {
  const [moduleFilter, setModuleFilter] = useState<ModuleFilter>("all");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [transitionFilter, setTransitionFilter] = useState<TransitionKind | "all">("all");
  const rows = policyFeatureRows(device);
  if (rows.length === 0) return null;

  const reviewCount = rows.filter(({ kind }) => kind === "review").length;
  const missingCount = rows.filter(({ kind }) => kind === "missing").length;
  const deltas = policyDeltas(rows);
  const visibleRows = rows.map((row, index) => ({ ...row, delta: deltas[index] }))
    .filter(({ module, kind, status, delta }) =>
      (moduleFilter === "all" || moduleFilter === module) &&
      (kindFilter === "all" || kindFilter === kind) &&
      (statusFilter === "all" || (statusFilter === "missing" ? status === null : statusFilter === status)) &&
      (transitionFilter === "all" || transitionFilter === delta.kind));

  return (
    <details className="mgmt-policy-features" data-testid="policy-features">
      <summary data-testid="policy-features-toggle">기능·정책 보고 대조</summary>
      <p>모듈 × 보고 기준 전체 {rows.length}건 · 대조 필요 {reviewCount}건 · 근거 부족 {missingCount}건</p>
      <p>
        같은 순번의 같은 모듈에서 사용 가능 보고와 유효 설정 거부가 함께 나오거나, 정책 차단 보고와
        유효 설정 허용이 함께 나오면 대조 필요로 표시합니다. 이 보고만으로는 정책 위반 여부, 원인,
        실제 실행 권한 또는 정책 집행 여부를 판단할 수 없습니다.
        현장 권한 필요 보고만으로는 실제 OS 권한 변경이나 정책 거부 여부를 판단할 수 없습니다.
      </p>
      <p>
        같은 모듈의 직전 순번과 비교합니다. 기능 상태 또는 유효 설정 미보고, 순번 누락, 서버 수신 시각 역전은
        비교 불가로 표시합니다. 정책 버전만 변경된 경우 변화 없음으로 표시합니다.
      </p>
      <div className="mgmt-policy-features__filters">
        <label>
          모듈
          <select data-testid="policy-features-module" value={moduleFilter}
            onChange={event => setModuleFilter(event.currentTarget.value as ModuleFilter)}>
            <option value="all">전체</option>
            <option value="terminal">{moduleLabels.terminal}</option>
            <option value="clipboard.text-image">{moduleLabels["clipboard.text-image"]}</option>
          </select>
        </label>
        <label>
          조건
          <select data-testid="policy-features-kind" value={kindFilter}
            onChange={event => setKindFilter(event.currentTarget.value as KindFilter)}>
            <option value="all">전체</option>
            <option value="review">{kindLabels.review}</option>
            <option value="missing">{kindLabels.missing}</option>
            <option value="other">{kindLabels.other}</option>
          </select>
        </label>
        <label>
          기능 보고 상태
          <select data-testid="policy-features-status" value={statusFilter}
            onChange={event => setStatusFilter(event.currentTarget.value as StatusFilter)}>
            <option value="all">전체</option>
            {reportedStatuses.map(status => (
              <option key={status} value={status}>{reportedFeatureLabels[status]}</option>
            ))}
            <option value="missing">미보고</option>
          </select>
        </label>
        <PolicyTransitionFilter value={transitionFilter} onChange={setTransitionFilter} />
        <button type="button" data-testid="policy-features-reset" onClick={() => {
          setModuleFilter("all");
          setKindFilter("all");
          setStatusFilter("all");
          setTransitionFilter("all");
        }}>
          초기화
        </button>
      </div>
      <p role="status">
        전체 {rows.length}건 중 {visibleRows.length}건 일치
        {visibleRows.length === 0 && " · 조건에 맞는 보고가 없습니다."}
      </p>
      {visibleRows.length > 0 && (
        <ol role="list">
          {visibleRows.map(({ sequence, receivedAt, module, status, effective, version, kind, delta }) => {
            const { previous, reason } = delta;
            const statusLabel = status === null ? "미확인" : reportedFeatureLabels[status];
            const effectiveLabel = effective === null ? "미확인" : actionLabels[effective];
            const versionLabel = version ?? "미확인";
            return (
              <li key={`${sequence}-${module}`} data-testid="policy-features-row">
                <dl>
                  <dt>순번</dt><dd>{sequence}</dd>
                  <dt>서버 수신 시각</dt>
                  <dd><PolicyReceiptTime receivedAt={receivedAt} instant={Date.parse(receivedAt)} /></dd>
                  <dt>모듈</dt><dd>{moduleLabels[module]}</dd>
                  <dt>기능 보고 상태</dt><dd>{statusLabel}</dd>
                  <dt>유효 설정</dt><dd>{effectiveLabel}</dd>
                  <dt>정책 버전</dt><dd>{versionLabel}</dd>
                  <dt>판정</dt><dd>{kindLabels[kind]}</dd>
                  <dt>직전 순번 대비</dt>
                  <dd data-testid="policy-features-transition">{transitionLabels[delta.kind]}</dd>
                  <dt>변경 전후</dt>
                  <dd className="mgmt-policy-features__delta" data-testid="policy-features-delta">
                    {reason !== null ? deltaReasonLabels[reason] : (
                      <>
                        <span>순번 {previous.sequence} → {sequence}</span>
                        <span>기능 {previous.status === null ? "미확인" : reportedFeatureLabels[previous.status]} → {statusLabel}</span>
                        <span>유효 설정 {previous.effective === null ? "미확인" : actionLabels[previous.effective]} → {effectiveLabel}</span>
                        <span>정책 버전 {previous.version ?? "미확인"} → {versionLabel}</span>
                      </>
                    )}
                  </dd>
                </dl>
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}
