import type { DeviceReport } from "../../../../management/scopedDevices/report.ts";
import "./report.css";

const labels = {
  en: {
    normal: "Report current at check",
    delayed: "Report delayed",
    "long-unreported": "Report long overdue",
    "never-reported": "No report",
    suspended: "Reporting paused",
    unavailable: "Report collection needs verification",
    received: "Last received",
  },
  ko: {
    normal: "조회 시 정상",
    delayed: "보고 지연",
    "long-unreported": "장기 미보고",
    "never-reported": "보고 없음",
    suspended: "보고 일시정지",
    unavailable: "수집 확인 필요",
    received: "마지막 수신",
  },
} as const;

const osNames = { linux: "Linux", windows: "Windows", macos: "macOS" };
const dateOptions = {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Seoul",
} satisfies Intl.DateTimeFormatOptions;
const dateFormats = {
  en: new Intl.DateTimeFormat("en", dateOptions),
  ko: new Intl.DateTimeFormat("ko", dateOptions),
};

export function DeviceReportStatus({ id, report, language }: {
  id: string;
  report: DeviceReport;
  language: keyof typeof labels;
}) {
  const { state, os, version, lastReportAt } = report;
  const copy = labels[language];
  const hasReceivedReport = state === "normal" || state === "delayed" || state === "long-unreported";

  return <div className="org-devices__report" data-testid={`scoped-report-${id}`}>
    <span className="org-devices__report-badge">{copy[state]}</span>
    {hasReceivedReport && os !== null && version !== null && lastReportAt !== null && <>
      <span>{osNames[os]} {version}</span>
      <span>{copy.received} <time dateTime={lastReportAt}>
        {dateFormats[language].format(new Date(lastReportAt))} KST
      </time></span>
    </>}
  </div>;
}
