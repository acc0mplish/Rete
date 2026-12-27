import { useId } from "react";
import type { ComponentType } from "react";
import type { DesktopBuild, EnrollmentEvent, EnrollmentHistory, FrontendBuild } from "./contracts.ts";
import { OS_LABELS } from "./contracts.ts";

const eventLabels: Record<EnrollmentEvent["kind"], string> = {
  registered: "최초 등록",
  moved: "사업장 이동",
  replaced: "세대 교체",
  retired: "퇴역",
  reactivated: "재편입",
  baseline: "기존 등록 확인",
};

export function InstallationEvidence({ desktopBuild, frontendBuild, enrollment, Timestamp }: {
  desktopBuild?: DesktopBuild;
  frontendBuild?: FrontendBuild;
  enrollment?: EnrollmentHistory;
  Timestamp: ComponentType<{ value: string }>;
}) {
  const buildHeadingId = useId();
  const desktopHeadingId = useId();
  const enrollmentHeadingId = useId();

  return (
    <>
      {desktopBuild && (
        <section className="mgmt-detail__section mgmt-detail__desktop-build"
          data-testid="desktop-build" aria-labelledby={desktopHeadingId}>
          <h3 id={desktopHeadingId}>데스크톱 빌드 근거</h3>
          <dl className="mgmt-detail__fields">
            <dt>바이너리 파일 버전</dt>
            <dd>{desktopBuild.version}</dd>
            <dt>대상 OS</dt>
            <dd>{OS_LABELS[desktopBuild.os]}</dd>
            <dt>빌드 프로필</dt>
            <dd>{desktopBuild.profile}</dd>
            <dt>터미널 제외 플래그</dt>
            <dd>{desktopBuild.terminalExcluded ? "설정됨" : "설정 안 됨"}</dd>
            <dt>마이크 제외 플래그</dt>
            <dd>{desktopBuild.microphoneExcluded ? "설정됨" : "설정 안 됨"}</dd>
            <dt>서버 수신 시각</dt>
            <dd><Timestamp value={desktopBuild.receivedAt} /></dd>
          </dl>
          <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
            데스크톱 바이너리 파일에서 추출해 보고한 정보입니다. 제외 플래그가 설정되지 않아도 기능 포함을 보장하지 않습니다.
            이 정보로 서명, 실행 상태, 설치본 동일성, 권한을 확인할 수 없습니다.
          </p>
        </section>
      )}
      {frontendBuild && (
        <section className="mgmt-detail__section" data-testid="frontend-build" aria-labelledby={buildHeadingId}>
          <h3 id={buildHeadingId}>웹 프런트엔드 빌드</h3>
          <dl className="mgmt-detail__fields">
            <dt>빌드 프로필</dt>
            <dd>{frontendBuild.profile}</dd>
            <dt>터미널 모듈 엔트리</dt>
            <dd data-testid="build-terminal">{frontendBuild.terminal ? "포함" : "미포함"}</dd>
            <dt>텍스트·이미지 클립보드 모듈 엔트리</dt>
            <dd data-testid="build-clipboard">{frontendBuild.clipboard ? "포함" : "미포함"}</dd>
            <dt>서버 수신 시각</dt>
            <dd><Timestamp value={frontendBuild.receivedAt} /></dd>
          </dl>
          <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
            빌드 정보로 실제 권한이나 실행 가능 여부를 확인할 수 없습니다.
          </p>
        </section>
      )}
      {enrollment && (
        <section className="mgmt-detail__section" data-testid="enrollment-history" aria-labelledby={enrollmentHeadingId}>
          <h3 id={enrollmentHeadingId}>등록 변경 이력</h3>
          <dl className="mgmt-detail__fields">
            <dt>현재 등록 세대</dt>
            <dd>{enrollment.generation}</dd>
          </dl>
          {enrollment.events.length > 0 ? (
            <ol className="mgmt-detail__timeline mgmt-detail__enrollment-events">
              {enrollment.events.map(({ kind, generation, siteId, recordedAt }, index) => (
                <li key={index}>
                  <strong>{eventLabels[kind]}</strong>
                  <dl className="mgmt-detail__fields">
                    <dt>사업장 ID</dt>
                    <dd>{siteId}</dd>
                    <dt>등록 세대</dt>
                    <dd>{generation}</dd>
                    <dt>기록 시각</dt>
                    <dd><Timestamp value={recordedAt} /></dd>
                  </dl>
                </li>
              ))}
            </ol>
          ) : <p className="mgmt-detail__muted mgmt-detail__feature-guidance">표시할 등록 변경 이력이 없습니다.</p>}
        </section>
      )}
    </>
  );
}
