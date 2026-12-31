import { useId } from "react";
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
    unknown: "Report status unknown",
    received: "Last received",
    summaryTitle: "Report summary",
    summaryScope: "Current list only, not the whole fleet",
    summaryCount: (count: number) => count === 1 ? "1 device" : `${count} devices`,
  },
  ko: {
    normal: "조회 시 정상",
    delayed: "보고 지연",
    "long-unreported": "장기 미보고",
    "never-reported": "보고 없음",
    suspended: "보고 일시정지",
    unavailable: "수집 확인 필요",
    unknown: "보고 상태 알 수 없음",
    received: "마지막 수신",
    summaryTitle: "보고 요약",
    summaryScope: "현재 목록만 집계(전체 기기 아님)",
    summaryCount: (count: number) => `기기 ${count}대`,
  },
} as const;

export const reportSummaryStates = [
  "normal", "delayed", "long-unreported", "never-reported", "suspended", "unavailable", "unknown",
] as const;
export type ReportSummaryState = (typeof reportSummaryStates)[number];
type ReportSummaryRow = { readonly report?: { readonly state?: unknown } | null };

export function summarizeReportStates(rows: readonly ReportSummaryRow[]): {
  state: ReportSummaryState;
  count: number;
}[] {
  const counts = Object.fromEntries(reportSummaryStates.map(state => [state, 0] as const)) as Record<
    ReportSummaryState, number
  >;
  for (const row of rows) {
    const value = row.report?.state;
    const state = typeof value === "string" && (reportSummaryStates as readonly string[]).includes(value)
      ? value as ReportSummaryState : "unknown";
    counts[state] += 1;
  }
  return reportSummaryStates.flatMap(state => counts[state] > 0 ? [{ state, count: counts[state] }] : []);
}

export function DeviceReportSummary({ rows, language }: {
  rows: readonly ReportSummaryRow[];
  language: keyof typeof labels;
}) {
  const heading = useId();
  const counts = summarizeReportStates(rows);
  if (counts.length === 0) return null;
  const copy = labels[language];

  return <section className="org-devices__report-summary" data-testid="scoped-report-summary"
    aria-labelledby={heading}>
    <h3 className="org-devices__report-summary-title" id={heading}>{copy.summaryTitle}</h3>
    <p className="org-devices__report-summary-scope">{copy.summaryScope}</p>
    <ul className="org-devices__report-summary-list" role="list">
      {counts.map(({ state, count }) => <li key={state} className="org-devices__report-summary-item"
        data-state={state}>
        <span className="org-devices__report-badge">{copy[state]}</span>
        <span className="org-devices__report-summary-count">{copy.summaryCount(count)}</span>
      </li>)}
    </ul>
  </section>;
}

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
