import { REPORT_STATES, REPORT_STATE_LABELS } from "./contracts.ts";
import type { FeatureId, FeatureStatus, GroupBrowseFilter, GroupHealth } from "./contracts.ts";

const features = {
  terminal: "터미널",
  "clipboard.text-image": "클립보드 텍스트·이미지",
  "core.host": "호스트",
} satisfies Record<FeatureId, string>;
const statuses = {
  available: "사용 가능으로 보고됨",
  "not-included": "빌드 미포함",
  "policy-blocked": "정책 차단",
  "permission-required": "현장 권한 필요",
  "not-applicable": "해당 없음",
  unknown: "미확인",
} satisfies Record<FeatureStatus, string>;
const featureIds = Object.keys(features) as FeatureId[];
const featureStatuses = Object.keys(statuses) as FeatureStatus[];
const formatCount = new Intl.NumberFormat("ko-KR");

function Count({ label, featureLabel, count, testId, onBrowse }: {
  label: string;
  featureLabel?: string;
  count: number;
  testId: string;
  onBrowse?: () => void;
}) {
  const value = formatCount.format(count);
  return <div>
    <dt>{label}</dt>
    <dd>{count > 0 && onBrowse
      ? <button type="button" className="org-button" data-testid={testId} onClick={onBrowse}
          aria-label={`${featureLabel ? `${featureLabel} ` : ""}${label} 기기 ${value}대 보기`}>{value}</button>
      : <span data-testid={testId}>{value}</span>}
    </dd>
  </div>;
}

export function GroupFeatures({ featureCounts, reportStates, onBrowse }: {
  featureCounts: NonNullable<GroupHealth["featureCounts"]>;
  reportStates: NonNullable<GroupHealth["reportStates"]>;
  onBrowse?: (filter: GroupBrowseFilter) => void;
}) {
  return <details className="group-features">
    <summary data-testid="group-features-toggle">기능별 보고 및 기기 보고 상태</summary>
    <p>기능 상태는 기기의 마지막 보고 기준입니다. 미확인은 기능 값 또는 보고가 없는 경우입니다.
      실제 기능 사용 가능 여부나 접속 권한은 별도로 확인해야 합니다.</p>
    <div className="group-health-metrics">
      {featureIds.map(feature => <div key={feature}>
        <h3>{features[feature]}</h3>
        <dl className="group-health-counts">
          {featureStatuses.map(featureStatus => <Count key={featureStatus}
            label={statuses[featureStatus]} featureLabel={features[feature]}
            count={featureCounts[feature][featureStatus]}
            testId={`group-feature-${feature}-${featureStatus}`}
            onBrowse={onBrowse && (() => onBrowse({ feature, featureStatus }))} />)}
        </dl>
      </div>)}
      <div>
        <h3>기기 목록의 보고 상태</h3>
        <p>보고가 정지되었거나 사업장 보고 장애가 있는 기기도 기기 목록의 보고 상태로 집계합니다.</p>
        <dl className="group-health-counts">
          {REPORT_STATES.map(status => <Count key={status}
            label={REPORT_STATE_LABELS[status]} count={reportStates[status]}
            testId={`group-report-${status}`}
            onBrowse={onBrowse && (() => onBrowse({ status }))} />)}
        </dl>
      </div>
    </div>
  </details>;
}
