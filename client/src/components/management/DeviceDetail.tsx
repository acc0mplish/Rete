import type { ReactNode } from "react";
import { OS_LABELS, REPORT_STATE_LABELS } from "./contracts.ts";
import type { DeviceDetailProps, InventoryError, Observation } from "./contracts.ts";
import "./detail.css";

const missingLabels: Record<Extract<Observation<unknown>, { kind: "missing" }>["reason"], string> = {
  "not-collected": "미수집",
  unsupported: "지원 안 함",
  forbidden: "권한 부족",
};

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

function Timestamp({ value }: { value: string | null }) {
  const instant = value === null ? NaN : Date.parse(value);
  if (!Number.isFinite(instant) || value === null) return <>기록 없음</>;
  return <time dateTime={value}>{timestampFormat.format(instant)} UTC</time>;
}

function ObservationValue<Value>({ observation, render }: {
  observation: Observation<Value>;
  render: (value: Value) => ReactNode;
}) {
  return (
    <>
      {observation.kind === "observed" ? render(observation.value) : missingLabels[observation.reason]}
      {observation.observedAt !== null && (
        <small className="mgmt-detail__timestamp">관측 <Timestamp value={observation.observedAt} /></small>
      )}
    </>
  );
}

export function DeviceDetail({ id, detail, layout, onClose, onRetry, onRegisterHeading, assignmentEditor }: DeviceDetailProps) {
  const device = detail.kind === "ready" && detail.data.id === id ? detail.data : null;
  const error = detail.kind === "error" ? detail.error : null;
  const refreshing = device !== null && detail.kind === "ready" && detail.refreshing;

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
            {device.collectionOutage && (
              <aside className="mgmt-detail__notice mgmt-detail__notice--outage" role="status">
                <strong>{device.collectionOutage.site.label} 보고 수집 장애</strong>
                <p>마지막으로 확인된 보고 상태를 표시합니다.</p>
                <p>수집 마지막 확인 · <Timestamp value={device.collectionOutage.lastConfirmedAt} /></p>
              </aside>
            )}

            <section className="mgmt-detail__section">
              <h3>설치 및 보고</h3>
              <dl className="mgmt-detail__fields">
                <dt>설치본 ID</dt><dd><code>{device.id}</code></dd>
                <dt>보고 상태</dt>
                <dd><span className={`mgmt-detail__state mgmt-detail__state--${device.reportState}`}>
                  {REPORT_STATE_LABELS[device.reportState]}
                </span></dd>
                <dt>마지막 보고</dt><dd><Timestamp value={device.lastReportAt} /></dd>
                <dt>운영체제</dt><dd>{OS_LABELS[device.os]}</dd>
                <dt>설치 버전</dt><dd>{device.version}</dd>
                <dt>프로필</dt>
                <dd><ObservationValue observation={device.profile} render={value => value} /></dd>
              </dl>
            </section>

            <section className="mgmt-detail__section">
              <h3>소속 및 담당자</h3>
              <dl className="mgmt-detail__fields">
                <dt>사업장</dt><dd>{device.site.label}</dd>
                <dt>그룹</dt><dd>{device.group?.label ?? "미배정"}</dd>
                <dt>담당자</dt><dd>{device.owner ?? "미배정"}</dd>
              </dl>
              {assignmentEditor}
            </section>

            <section className="mgmt-detail__section">
              <h3>마지막 오류</h3>
              <ObservationValue observation={device.lastError} render={value => value ? (
                <div className="mgmt-detail__notice">
                  <p><strong>{value.message}</strong></p>
                  <p>확인 방법 · {value.nextStep}</p>
                </div>
              ) : "보고된 오류 없음"} />
            </section>

            <section className="mgmt-detail__section">
              <h3>기능 상태</h3>
              {device.capabilities.length ? (
                <dl className="mgmt-detail__fields">
                  {device.capabilities.map(capability => (
                    <div className="mgmt-detail__capability" key={capability.id}>
                      <dt>{capability.label}</dt>
                      <dd>
                        <ObservationValue observation={capability.available} render={value => value ? "사용 가능" : "사용 불가"} />
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : <p className="mgmt-detail__muted">보고된 기능 없음</p>}
            </section>

            <section className="mgmt-detail__section">
              <h3>{device.editVersion ? "분류 변경 이력" : "보고 이력"}</h3>
              <ObservationValue observation={device.history} render={entries => entries.length ? (
                <ol className="mgmt-detail__timeline">
                  {entries.map(({ receivedAt, summary }, index) => (
                    <li key={`${receivedAt}-${index}`}>
                      <small className="mgmt-detail__muted"><Timestamp value={receivedAt} /></small>
                      <p>{summary}</p>
                    </li>
                  ))}
                </ol>
              ) : device.editVersion ? "기록된 분류 변경 없음" : "기록된 보고 이력 없음"} />
            </section>
          </>
        )}
      </div>
    </section>
  );
}
