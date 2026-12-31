import { detailPolicyFreshness } from "../../../management/policyFreshness.ts";
import { createRef, useId, useState } from "react";
import type { ReactNode } from "react";
import { OS_LABELS, REPORT_STATE_LABELS, VERSION_STATE_LABELS } from "./contracts.ts";
import type { DeviceDetailProps, DeviceRecord, InventoryError, Observation, RecentReport, ReportedFeatureStatus } from "./contracts.ts";
import { BuildComparison } from "./BuildComparison.tsx";
import { FeatureComparison } from "./FeatureComparison.tsx";
import { InstallationEvidence } from "./InstallationEvidence.tsx";
import { FirstReceipt } from "./FirstReceipt.tsx";
import { PlatformChecks } from "./PlatformChecks.tsx";
import { PreflightCompare } from "./PreflightCompare.tsx";
import { PreflightHistory } from "./PreflightHistory.tsx";
import { PolicyEvidencePanel } from "./PolicyEvidencePanel.tsx";
import { PolicyFeatures } from "./PolicyFeatures.tsx";
import { PolicyHistory } from "./PolicyHistory.tsx";
import { ReportRecoveryEvidence } from "./ReportRecoveryEvidence.tsx";
import { FieldReturnEvidence } from "./FieldReturnEvidence.tsx";
import { formatDeviceTags } from "./tags.ts";
import { DetailNextStep } from "./DeviceGuidance.tsx";
import { FeatureHistory, reportedFeatureLabels } from "./FeatureHistory.tsx";
import { controllerHost } from "./featureContext.ts";
import { DesktopHistory } from "./DesktopHistory.tsx";
import { ReportCertificatePanel } from "./ReportCertificatePanel.tsx";
import { RegistrationEvidence } from "./RegistrationEvidence.tsx";
import { SupportRecheck } from "./SupportRecheck.tsx";
import { MobileRole } from "./MobileRole.tsx";
import { mobileRoleDetailFromDevice, mobileRoleDetailFromValue } from "../../../management/mobileRole.ts";
import "./detail.css";

const missingLabels: Record<Extract<Observation<unknown>, { kind: "missing" }>["reason"], string> = {
  "not-collected": "미수집",
  unsupported: "지원 안 함",
  forbidden: "권한 부족",
};

const reportedFeatureGuidance: Partial<Record<ReportedFeatureStatus, string>> = {
  "not-included": "설치본의 빌드 프로필과 기능 포함 여부를 확인하세요.",
  "policy-blocked": "기기에서 현재 정책 설정을 확인하세요.",
  "permission-required": "기기에서 기능에 필요한 권한을 확인하세요.",
  "not-applicable": "기기의 운영체제와 기능 지원 조건을 확인하세요.",
};

const featurePermissionNames = new Map([
  ["terminal", "터미널"],
  ["clipboard.text-image", "클립보드"],
  ["core.host", "화면"],
]);

const errorMessages: Record<InventoryError["code"], string> = {
  "invalid-query": "상세 조회 요청을 처리할 수 없습니다.",
  "cursor-expired": "조회 기준이 만료되었습니다. 다시 시도해 주세요.",
  unauthenticated: "기기 상세를 보려면 다시 로그인해 주세요.",
  forbidden: "기기 상세 조회 권한이 없습니다. 조직 관리자에게 문의해 주세요.",
  "no-membership": "배정된 조직이 없습니다. 조직 관리자에게 문의해 주세요.",
  "not-found": "조회할 수 있는 기기를 찾지 못했습니다.",
  unavailable: "기기 상세를 불러오지 못했습니다. 다시 시도해 주세요.",
};

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "UTC",
});

function parseUtcTimestamp(value: string): number {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return NaN;
  const canonical = new Date(instant).toISOString();
  return value === canonical || value === canonical.replace(".000Z", "Z") ? instant : NaN;
}

function Timestamp({ value }: { value: string | null }) {
  const instant = value === null ? NaN : parseUtcTimestamp(value);
  if (!Number.isFinite(instant) || value === null) return <>기록 없음</>;
  return <time dateTime={value}>{timestampFormat.format(instant)} UTC</time>;
}

function ObservationValue<Value>({ observation, render, timestampLabel = "관측" }: {
  observation: Observation<Value>;
  render: (value: Value) => ReactNode;
  timestampLabel?: string;
}) {
  return (
    <>
      {observation.kind === "observed" ? render(observation.value) : missingLabels[observation.reason]}
      {observation.observedAt !== null && (
        <small className="mgmt-detail__timestamp">{timestampLabel} <Timestamp value={observation.observedAt} /></small>
      )}
    </>
  );
}

const delayedIntervalMs = 180_000;
const longIntervalMs = 900_000;

function reportInterval(report: RecentReport, previous: RecentReport): number | null {
  const elapsed = parseUtcTimestamp(report.receivedAt) - parseUtcTimestamp(previous.receivedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 && report.sequence > previous.sequence ? elapsed : null;
}

function canCompareReports(after: RecentReport, before: RecentReport): boolean {
  return Number.isSafeInteger(after.sequence) && Number.isSafeInteger(before.sequence)
    && before.sequence > 0 && reportInterval(after, before) !== null;
}

function ReportTransitions({ reports }: { reports: readonly RecentReport[] }) {
  const headingId = useId();
  const recent = reports.slice(0, 20);
  let comparable = 0;
  let changed = 0;
  let latestChange: { before: RecentReport; after: RecentReport } | undefined;

  // Accepted reports are returned newest first for the current binding.
  for (let index = 1; index < recent.length; index += 1) {
    const after = recent[index - 1];
    const before = recent[index];
    if (!canCompareReports(after, before)) continue;

    comparable += 1;
    if (before.os !== after.os || before.version !== after.version) {
      changed += 1;
      latestChange ??= { before, after };
    }
  }

  return (
    <section className="mgmt-detail__transitions" data-testid="report-transitions" aria-labelledby={headingId}>
      <h4 id={headingId}>최근 보고의 운영체제·버전 변경</h4>
      <p className="mgmt-detail__muted">비교 가능 {comparable}쌍 · 변경 {changed}쌍</p>
      {latestChange ? (
        <>
          <p><strong>가장 최근 변경</strong></p>
          <dl className="mgmt-detail__fields">
            <dt>운영체제 (이전 → 이후)</dt>
            <dd>{OS_LABELS[latestChange.before.os]} → {OS_LABELS[latestChange.after.os]}</dd>
            <dt>보고 버전 (이전 → 이후)</dt>
            <dd>{latestChange.before.version} → {latestChange.after.version}</dd>
            <dt>이후 보고의 서버 수신 시각</dt>
            <dd><Timestamp value={latestChange.after.receivedAt} /></dd>
          </dl>
        </>
      ) : (
        <p>{recent.length < 2 ? "수락된 보고가 2건 미만입니다."
          : comparable === 0 ? "비교 가능한 보고 쌍이 없습니다."
          : "비교 가능한 보고에서 운영체제·버전 변경이 없습니다."}</p>
      )}
    </section>
  );
}

function RecentReports({ reports, device }: { reports: readonly RecentReport[]; device: DeviceRecord }) {
  const [expanded, setExpanded] = useState(false);
  const headingId = useId();
  const listId = useId();
  const canExpand = reports.length > 3;
  const visibleReports = expanded ? reports : reports.slice(0, 3);
  const [latest, previous] = reports;
  const latestInterval = latest && previous ? reportInterval(latest, previous) : null;
  const showNormalInterval = latest && device.reportState === "normal" && !device.collectionOutage
    && device.lastReportAt !== null && latestInterval !== null && latestInterval <= delayedIntervalMs
    && parseUtcTimestamp(latest.receivedAt) === parseUtcTimestamp(device.lastReportAt);

  return (
    <section className="mgmt-detail__section" data-testid="recent-reports" aria-labelledby={headingId}>
      <h3 id={headingId}>최근 상태 보고</h3>
      {reports.length === 0 ? (
        <p className="mgmt-detail__muted">수락된 상태 보고가 없습니다.</p>
      ) : (
        <>
          <p className="mgmt-detail__muted">
            서버가 수락한 최신 20건까지 표시합니다. 순번 차이만으로 전송 장애를 판단할 수 없습니다.
          </p>
          {showNormalInterval && <p className="mgmt-detail__normal-interval">최근 2회 수신 간격 정상</p>}
          <ol id={listId} className="mgmt-detail__reports" role="list">
            {visibleReports.map((report, index) => {
              const { sequence, receivedAt, os, version } = report;
              const previousReport = reports[index + 1];
              const interval = previousReport ? reportInterval(report, previousReport) : null;
              const delayLabel = interval === null || device.collectionOutage ? null
                : interval > longIntervalMs ? "900초 초과"
                : interval > delayedIntervalMs ? "180초 초과" : null;
              return (
                <li key={sequence} data-testid="report-entry">
                  <dl className="mgmt-detail__fields">
                    <dt>서버 수신 시각</dt><dd><Timestamp value={receivedAt} /></dd>
                    <dt>순번</dt><dd>{sequence}</dd>
                    <dt>운영체제</dt><dd>{OS_LABELS[os]}</dd>
                    <dt>보고 버전</dt><dd>{version}</dd>
                    <dt>이전 보고 수신 시각</dt>
                    <dd>{previousReport ? <Timestamp value={previousReport.receivedAt} /> : "기록 없음"}</dd>
                    <dt>수신 간격</dt>
                    <dd>
                      {interval === null ? (previousReport ? "비교 불가" : "비교 자료 없음") : `${interval / 1000}초`}
                      {delayLabel && <span className="mgmt-detail__interval-delay"> · {delayLabel}</span>}
                    </dd>
                  </dl>
                </li>
              );
            })}
          </ol>
          {canExpand && (
            <button type="button" className="mgmt-detail__toggle-reports" data-testid="toggle-reports"
              aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
              {expanded ? "상태 보고 접기" : "상태 보고 더 보기"}
            </button>
          )}
        </>
      )}
      <ReportTransitions reports={reports} />
    </section>
  );
}

type DeviceDetailViewProps = DeviceDetailProps & {
  /** Optional host-supplied mobile observation for this device. */
  readonly mobileRole?: unknown;
  readonly language?: "ko" | "en";
};

export function DeviceDetail({
  id, detail, layout, onClose, onRetry, onRegisterHeading, assignmentEditor, assignmentReceipt, canComparePreflight,
  mobileRole, language = "ko",
}: DeviceDetailViewProps) {
  const reportHeading = createRef<HTMLHeadingElement>();
  const versionHeading = createRef<HTMLHeadingElement>();
  const featureHeading = createRef<HTMLHeadingElement>();
  const policyHeading = createRef<HTMLHeadingElement>();
  const device = detail.kind === "ready" && detail.data.id === id ? detail.data : null;
  const error = detail.kind === "error" ? detail.error : null;
  const refreshing = device !== null && detail.kind === "ready" && detail.refreshing;
  const delayed = device?.reportState === "delayed";
  const longUnreported = device?.reportState === "long-unreported";
  const outage = device?.collectionOutage;
  const pending = device?.reportState === "pending";
  const frozen = Boolean(outage) && !pending;
  const reportUncertain = Boolean(outage) || pending;
  const reportSuspended = device?.reportSuspended === true;
  const historicalReport = delayed || longUnreported || ((reportSuspended || reportUncertain) && device?.lastReportAt != null);
  const reportAfterConfirmation = outage?.lastConfirmedAt != null && device?.lastReportAt != null
    && parseUtcTimestamp(device.lastReportAt) > parseUtcTimestamp(outage.lastConfirmedAt);
  const featureHeadingLabel = pending && !reportSuspended && device?.lastReportAt != null
    ? "최신 수신 보고의 기능 상태" : historicalReport ? "이전 보고의 기능 상태" : "보고된 기능 상태";
  const recentReports = device?.recentReports;
  const hasReportedFeatures = device?.capabilities.some(capability => capability.reportedStatus !== undefined);
  const isControllerHost = device != null && controllerHost(device);
  const classificationHistory = recentReports !== undefined || Boolean(device?.editVersion);
  const history = device?.history;
  const showHistory = history && !(recentReports !== undefined && history.kind === "missing" && history.reason === "forbidden");
  // Mobile role observations are separate from installation report state.
  // Render only when the detail response or host actually carries them.
  const mobileDetail = device
    ? mobileRole !== undefined
      ? mobileRoleDetailFromValue(device, mobileRole)
      : mobileRoleDetailFromDevice(device)
    : null;
  return (
    <section
      className={`mgmt-detail mgmt-detail--${layout}`}
      data-testid="detail"
      aria-label="기기 상세"
    >
      <header className="mgmt-detail__header">
        <div className="mgmt-detail__title">
          <p>기기 상세</p>
          <h2 ref={onRegisterHeading} tabIndex={-1}>{device?.name ?? "설치본 상세"}</h2>
          {device?.alias && <p>별칭 · {device.alias}</p>}
        </div>
        <button
          type="button"
          className="mgmt-detail__close"
          data-testid="close-detail"
          aria-label="기기 상세 닫기"
          onClick={onClose}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <div className="mgmt-detail__body">
        {device && !refreshing && (
          <DetailNextStep device={device} targets={{
            report: { heading: reportHeading, label: "설치 및 보고" },
            version: device.versionTarget ? { heading: versionHeading, label: "버전 목표" } : null,
            features: { heading: featureHeading, label: featureHeadingLabel },
            policy: device.policyEvidence ? { heading: policyHeading, label: "정책 보고 근거" } : null,
          }} />
        )}
        {assignmentReceipt}
        {error && (
          <div className="mgmt-detail__notice">
            <p role="alert">{errorMessages[error.code]}</p>
            {(error.status === 400 || error.status === 503) && (
              <button type="button" className="mgmt-detail__retry" data-testid="retry-detail" onClick={onRetry}>
                상세 다시 시도
              </button>
            )}
          </div>
        )}
        {!device && !error && <p role="status">기기 상세를 불러오는 중입니다.</p>}
        {device && (
          <>
            {refreshing && <p className="mgmt-detail__muted" role="status">기기 상세를 새로고침하는 중입니다.</p>}
            {reportSuspended && (
              <aside className="mgmt-detail__notice mgmt-detail__notice--report mgmt-detail__notice--warning"
                data-testid="report-suspended-detail" role="status">
                <strong>마지막 조회 상태 · 관리 보고 정지</strong>
                <p>정지 중에는 서버가 새 관리 보고를 수락하지 않습니다.</p>
                <p>{device.lastReportAt === null
                  ? "아직 수락된 보고가 없습니다."
                  : "표시된 설치 정보, 오류, 기능 상태는 마지막으로 수락한 보고 기준입니다."}</p>
                <p>보고 상태는 기존 수신 기록과 수집 상태에 따른 판정입니다. 현재 접속 및 기능 사용 가능 여부는 확인되지 않습니다.</p>
              </aside>
            )}
            {reportUncertain ? (
              <aside className="mgmt-detail__notice mgmt-detail__notice--report mgmt-detail__notice--warning" role="status">
                <strong>{outage ? `${outage.site.label} 보고 수집 장애` : "현재 보고 상태 확인 불가"}</strong>
                {frozen ? <p>마지막 확인 상태를 표시합니다. 현재 접속 및 기능 사용 가능 여부는 확인되지 않습니다.</p> : <>
                  <p>{device.lastReportAt === null
                    ? "현재 보고 상태를 확인할 수 없으며 마지막 수신 시각도 확인되지 않습니다."
                    : "현재 보고 상태와 기능 사용 가능 여부를 확인할 수 없습니다. 수신 정보는 최신 보고 기록입니다."}</p>
                  {reportAfterConfirmation
                    ? <p>수집 마지막 확인 이후 새 보고를 받았습니다. 확인 시점의 기기 상태를 복원할 수 없어 판정을 보류합니다.</p>
                    : outage && outage.lastConfirmedAt === null && <p>수집 마지막 확인 시각을 알 수 없어 판정을 보류합니다.</p>}
                </>}
                {outage && (
                  <p>수집 마지막 확인 · <Timestamp value={outage.lastConfirmedAt} /></p>
                )}
                {!reportSuspended && <p>조직 관리자에게 수집 상태를 확인하고, 수집이 복구된 뒤 최신 보고를 확인하세요.</p>}
              </aside>
            ) : reportSuspended ? null : delayed || longUnreported ? (
              <aside className="mgmt-detail__notice mgmt-detail__notice--report mgmt-detail__notice--warning" role="status">
                <strong>이전 보고 데이터</strong>
                <p>설치 정보, 오류, 기능 상태는 이전 보고 기준입니다. 현재 접속 및 기능 사용 가능 여부는 확인되지 않습니다.</p>
                <p>{longUnreported
                  ? "기기 전원, 네트워크 연결, Rete 실행 상태를 확인하세요."
                  : "잠시 후 새 보고가 들어오는지 확인하세요. 지연이 계속되면 기기의 네트워크와 Rete 실행 상태를 확인하세요."}</p>
              </aside>
            ) : device.reportState === "never-reported" ? (
              <aside className="mgmt-detail__notice mgmt-detail__notice--report" role="status">
                <strong>첫 보고 대기 중</strong>
                <p>등록 이후 성공한 보고가 없습니다. 기기에서 Rete가 실행 중이고 네트워크에 연결되어 있는지 확인하세요.</p>
              </aside>
            ) : null}

            <section className="mgmt-detail__section">
              <h3 ref={reportHeading} tabIndex={-1}>설치 및 보고</h3>
              <dl className="mgmt-detail__fields">
                <dt>설치본 ID</dt><dd><code>{device.id}</code></dd>
                <dt>{frozen ? "마지막 확인 상태" : "보고 상태"}</dt>
                <dd><span className={`mgmt-detail__state mgmt-detail__state--${frozen ? "frozen" : device.reportState}`}>
                  {REPORT_STATE_LABELS[device.reportState]}
                </span></dd>
                <dt>{reportUncertain ? "마지막 수신" : "마지막 성공 보고"}</dt>
                <dd><Timestamp value={device.lastReportAt} /></dd>
                <dt>운영체제</dt><dd>{OS_LABELS[device.os]}</dd>
                <dt>보고 버전</dt><dd>{device.lastReportAt === null ? "기록 없음" : device.version}</dd>
                <dt>프로필</dt>
                <dd><ObservationValue observation={device.profile} render={value => value}
                  timestampLabel={hasReportedFeatures ? "서버 수신 시각" : undefined} /></dd>
              </dl>
              <ReportRecoveryEvidence device={device} />
            </section>

            {!refreshing && device.fieldReturn && (
              <FieldReturnEvidence evidence={device.fieldReturn} />
            )}

            {!refreshing && device.reportCertificate !== undefined && (
              <ReportCertificatePanel certificate={device.reportCertificate}
                generation={device.enrollment?.generation} latest={recentReports?.[0]}
                lastReportAt={device.lastReportAt} />
            )}
            {!refreshing && <RegistrationEvidence device={device} />}
            {!refreshing && mobileDetail && (
              <section className="mgmt-detail__mobile-role" data-testid="device-mobile-role"
                aria-label="모바일 역할">
                <p className="mgmt-detail__muted">
                  모바일 앱이 별도로 보고한 역할입니다. 설치본의 보고 상태와 구분되며, 입력 표시는 관측된 준비 상태입니다.
                </p>
                <MobileRole key={JSON.stringify([mobileDetail.scope.organizationId, mobileDetail.scope.siteId,
                  mobileDetail.scope.deviceId, mobileDetail.scope.generation])}
                  dto={mobileDetail.dto} scope={mobileDetail.scope} language={language} />
              </section>
            )}
            <SupportRecheck key={id} device={device} refreshing={refreshing} onRefresh={onRetry} />

            {!refreshing && device.preflight && (
              <PlatformChecks os={device.os} preflight={device.preflight}
                historical={historicalReport || reportUncertain || reportSuspended}
                receivedAt={<Timestamp value={device.preflight.receivedAt} />} />
            )}
            {canComparePreflight && (
              <PreflightCompare key={`preflight-compare:${device.id}`} device={device} refreshing={refreshing} onRefresh={onRetry} />
            )}

            {!refreshing && device.enrollment !== undefined && device.preflightHistory !== undefined
              && recentReports !== undefined && (
                <PreflightHistory key={`PreflightHistory:${id}`} history={device.preflightHistory} reports={recentReports} />
            )}

            {device.versionTarget && (
              <section className="mgmt-detail__section" data-testid="detail-version-target">
                <h3 ref={versionHeading} tabIndex={-1}>버전 목표</h3>
                <dl className="mgmt-detail__fields">
                  <dt>목표 상태</dt><dd>{VERSION_STATE_LABELS[device.versionTarget.state]}</dd>
                  <dt>목표 버전</dt><dd>{device.versionTarget.target ?? "미지정"}</dd>
                  <dt>보고 버전</dt><dd>{device.lastReportAt === null ? "기록 없음" : device.version}</dd>
                  <dt>서버 수신 시각</dt><dd><Timestamp value={device.lastReportAt} /></dd>
                </dl>
                <p className="mgmt-detail__muted">
                  마지막 보고 기준입니다. 실제 설치 버전은 기기에서 직접 확인하세요.
                </p>
              </section>
            )}

            <section className="mgmt-detail__section">
              <h3>소속 및 담당자</h3>
              <dl className="mgmt-detail__fields">
                <dt>사업장</dt><dd>{device.site.label}</dd>
                <dt>그룹</dt><dd>{device.group?.label ?? "미배정"}</dd>
                <dt>담당자</dt><dd>{device.owner ?? "미배정"}</dd>
                <dt>태그</dt><dd className="rm-device-tags" data-testid="device-tags">{formatDeviceTags(device.tags)}</dd>
              </dl>
              {assignmentEditor}
            </section>

            <section className="mgmt-detail__section">
              <h3>{pending && !reportSuspended && device.lastReportAt !== null ? "최신 수신 보고의 오류" : historicalReport ? "이전 보고의 오류" : "마지막 오류"}</h3>
              <ObservationValue observation={device.lastError} render={value => value ? (
                <div className="mgmt-detail__notice">
                  <p><strong>{value.message}</strong></p>
                  <p>확인 방법 · {value.nextStep}</p>
                </div>
              ) : "보고된 오류 없음"} />
            </section>

            <section className="mgmt-detail__section" data-testid="reported-features">
              <h3 ref={featureHeading} tabIndex={-1}>{featureHeadingLabel}</h3>
              {device.capabilities.length ? (
                <dl className="mgmt-detail__fields">
                  {device.capabilities.map(capability => (
                    <div className="mgmt-detail__capability" key={capability.id} data-feature-id={capability.id}>
                      <dt>{capability.label}</dt>
                      <dd>
                        <ObservationValue
                          observation={capability.available}
                          timestampLabel={capability.reportedStatus === undefined ? undefined : "서버 수신 시각"}
                          render={value => {
                            const status = capability.reportedStatus;
                            if (status === undefined) {
                              return value ? reportedFeatureLabels.available : "사용 불가로 보고됨";
                            }
                            const guidance = isControllerHost && capability.id === "core.host" && status === "not-applicable"
                              ? "제어 전용 프로필에서는 호스트 기능을 제공하지 않습니다."
                              : reportedFeatureGuidance[status];
                            const permissionName = status === "permission-required" ? featurePermissionNames.get(capability.id) : undefined;
                            return <>
                              {reportedFeatureLabels[status]}
                              {guidance && (
                                <small className="mgmt-detail__feature-check">
                                  {guidance}
                                  {permissionName && (
                                    <span data-testid="feature-permission-step">
                                      {` 현장 기기에서 ${permissionName} 접근 권한을 확인하고, 새 보고가 수신되면 다시 조회하세요.`}
                                    </span>
                                  )}
                                </small>
                              )}
                            </>;
                          }}
                        />
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : <p className="mgmt-detail__muted">보고된 기능 없음</p>}
              {hasReportedFeatures && (
                <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
                  보고된 기능 상태는 기능 실행 승인과 무관합니다.
                </p>
              )}
            </section>

            {!refreshing && device.policyEvidence && (
              <PolicyEvidencePanel evidence={device.policyEvidence} parseTimestamp={parseUtcTimestamp} headingRef={policyHeading} freshness={detailPolicyFreshness(device)} />
            )}
            {!refreshing && device.policyEvidence && device.policyHistory && recentReports
              && device.reportState === "normal" && !reportSuspended && !outage && device.lastReportAt !== null && (
                <>
                  <PolicyHistory key={`PolicyHistory:${id}`} history={device.policyHistory} reports={recentReports}
                    parseTimestamp={parseUtcTimestamp} />
                  {device.featureHistory !== undefined && (
                    <PolicyFeatures
                      key={JSON.stringify([id, recentReports, device.policyHistory, device.featureHistory])}
                      device={device}
                    />
                  )}
                </>
            )}

            {!refreshing && <BuildComparison device={device} />}
            {!refreshing && <FeatureComparison device={device} />}
            <InstallationEvidence
              desktopBuild={device.desktopBuild}
              frontendBuild={device.frontendBuild}
              enrollment={device.enrollment}
              Timestamp={Timestamp}
            />
            {!refreshing && <FirstReceipt device={device} />}

            {recentReports !== undefined && <RecentReports key={`RecentReports:${id}`} reports={recentReports} device={device} />}
            {!refreshing && device.desktopHistory !== undefined && recentReports !== undefined && (
              <DesktopHistory key={`DesktopHistory:${id}`} history={device.desktopHistory} reports={recentReports} />
            )}
            {!refreshing && device.featureHistory !== undefined && (
              <FeatureHistory history={device.featureHistory} reports={recentReports ?? []}
                canCompare={canCompareReports} Timestamp={Timestamp} />
            )}

            {showHistory && (
              <section className="mgmt-detail__section">
                <h3>{classificationHistory ? "분류 변경 이력" : "보고 이력"}</h3>
                <ObservationValue observation={history} render={entries => entries.length ? (
                  <ol className="mgmt-detail__timeline">
                    {entries.map(({ receivedAt, summary }, index) => (
                      <li key={`${receivedAt}-${index}`}>
                        <small className="mgmt-detail__muted"><Timestamp value={receivedAt} /></small>
                        <p>{summary}</p>
                      </li>
                    ))}
                  </ol>
                ) : classificationHistory ? "기록된 분류 변경 없음" : "기록된 보고 이력 없음"} />
              </section>
            )}
          </>
        )}
      </div>
    </section>
  );
}
