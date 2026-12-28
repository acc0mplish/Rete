import { useId } from "react";
import type { DeviceRecord } from "./contracts.ts";

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  hourCycle: "h23",
  timeZone: "Asia/Seoul",
});

export function FirstReceipt({ device }: { device: DeviceRecord }) {
  const headingId = useId();
  const { enrollment, firstReceipt, lastReportAt } = device;
  if (!enrollment || firstReceipt === undefined) return null;

  return (
    <section className="mgmt-detail__section" data-testid="first-receipt" aria-labelledby={headingId}>
      <h3 id={headingId}>현재 결속의 첫 수신</h3>
      <dl className="mgmt-detail__fields">
        <dt>현재 등록 세대</dt>
        <dd>{enrollment.generation}</dd>
        {firstReceipt && (
          <>
            <dt>첫 수신 순번</dt>
            <dd>{firstReceipt.sequence}</dd>
            <dt>첫 수신 시각</dt>
            <dd><time dateTime={firstReceipt.receivedAt}>{timestampFormat.format(Date.parse(firstReceipt.receivedAt))} KST</time></dd>
          </>
        )}
      </dl>
      {firstReceipt === null && <p>{lastReportAt === null ? "첫 보고 대기" : "첫 수신 근거 없음"}</p>}
      <p className="mgmt-detail__muted">
        첫 수신은 서버의 보고 수락을 뜻합니다. 실제 배포 성공이나 원격 권한을 입증하지 않습니다.
      </p>
    </section>
  );
}
