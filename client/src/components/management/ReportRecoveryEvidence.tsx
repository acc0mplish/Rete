import { useId } from "react";
import type { DeviceRecord } from "./contracts.ts";

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
  timeZone: "UTC",
});

function ReceiptTime({ value }: { value: string }) {
  return <time dateTime={value}>{timestampFormat.format(new Date(value))} UTC</time>;
}

export function ReportRecoveryEvidence({ device }: { device: DeviceRecord }) {
  const headingId = useId();
  const recovery = device.reportRecovery;
  if (!recovery || device.reportControl?.suspended !== false || device.reportSuspended
    || device.collectionOutage || device.reportState !== "normal" || device.lastReportAt === null) {
    return null;
  }

  const confirmed = recovery.phase === "confirmed";
  return (
    <section className="mgmt-detail__report-recovery" aria-labelledby={headingId} data-testid="report-recovery">
      <h4 id={headingId}>{confirmed ? "보고 지연 후 연속 2회 수신" : "보고 지연 후 첫 수신"}</h4>
      <dl className="mgmt-detail__fields">
        <dt>지연 전 마지막 수신</dt><dd><ReceiptTime value={recovery.previousAt} /></dd>
        <dt>첫 수신</dt><dd><ReceiptTime value={recovery.firstAt} /></dd>
        {confirmed && recovery.confirmedAt !== null && (
          <><dt>두 번째 수신</dt><dd><ReceiptTime value={recovery.confirmedAt} /></dd></>
        )}
      </dl>
      <p>서버 수신 간격이 180초를 초과하면 지연으로 봅니다. 첫 수신 후 180초 이내에 다음 보고를 받으면 연속 2회 수신으로 표시합니다.</p>
      <p>장애 원인 해소와 장애 종료 여부는 확인되지 않았습니다.</p>
    </section>
  );
}
