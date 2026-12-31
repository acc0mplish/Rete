import { OS_LABELS, REPORT_STATES, REPORT_STATE_LABELS } from "../contracts.ts";
import type { ClientPage, DeviceOs, DeviceRow, ReportState } from "../contracts.ts";

const SUSPENDED_REPORT_LABEL = "보고 중지";
const MISSING_VALUE_LABEL = "미보고";
const UNKNOWN_REPORT_LABEL = "보고 상태 미확인";

/** Return the page counts only when every state is a nonnegative safe integer and the sum matches total. */
function readReportCounts(page: ClientPage): Readonly<Record<ReportState, number>> | null {
  if (page == null || typeof page !== "object") return null;
  const { counts, total } = page as { counts?: unknown; total?: unknown };
  if (total === undefined || typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) return null;
  if (counts == null || typeof counts !== "object" || Array.isArray(counts)) return null;

  const record = counts as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== REPORT_STATES.length ||
    keys.some((key) => !(REPORT_STATES as readonly string[]).includes(key))) return null;

  let sum = 0;
  for (const state of REPORT_STATES) {
    if (!Object.hasOwn(record, state)) return null;
    const value = record[state];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    sum += value;
    if (!Number.isSafeInteger(sum)) return null;
  }
  return sum === total ? (record as unknown as Readonly<Record<ReportState, number>>) : null;
}

function readReportStatus(row: DeviceRow): { readonly label: string; readonly suspended: boolean } {
  if (row?.reportSuspended === true) return { label: SUSPENDED_REPORT_LABEL, suspended: true };
  const state = row?.reportState;
  if (typeof state === "string" && (REPORT_STATES as readonly string[]).includes(state) &&
    Object.hasOwn(REPORT_STATE_LABELS, state)) {
    return { label: REPORT_STATE_LABELS[state as ReportState], suspended: false };
  }
  return { label: UNKNOWN_REPORT_LABEL, suspended: false };
}

function readOsLabel(row: DeviceRow): string {
  const os = row?.os;
  if (typeof os === "string" && Object.hasOwn(OS_LABELS, os)) return OS_LABELS[os as DeviceOs];
  return OS_LABELS.unknown;
}

function readVersionLabel(row: DeviceRow): string {
  const version = row?.version;
  return typeof version === "string" && version.trim() !== "" ? version : MISSING_VALUE_LABEL;
}

function readDeviceId(row: DeviceRow): string {
  const id = row?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : "";
}

export function LiveReportSummary({ page }: { page: ClientPage }) {
  const counts = readReportCounts(page);
  if (counts === null) return null;

  return (
    <section
      className="org-workspace__report-summary"
      data-testid="workspace-report-counts"
      aria-label="보고 상태 요약"
    >
      <p className="org-workspace-live__note">검색 결과 기준</p>
      <dl className="org-workspace-live__report-list">
        {REPORT_STATES.map((state) => (
          <div key={state} className="org-workspace-live__report-item">
            <dt>{REPORT_STATE_LABELS[state]}</dt>
            <dd>{counts[state]}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function LiveDeviceStatus({ row }: { row: DeviceRow }) {
  if (row == null || typeof row !== "object") return null;

  const status = readReportStatus(row);
  const osLabel = readOsLabel(row);
  const version = readVersionLabel(row);
  const id = readDeviceId(row);

  return (
    <div
      className="org-workspace-live__device-status"
      data-testid={`workspace-device-status-${id}`}
    >
      <span
        className={status.suspended
          ? "org-workspace-live__badge org-workspace-live__badge--suspended"
          : "org-workspace-live__badge"}
      >
        <span className="org-workspace-live__label">보고 상태</span>{" "}
        <strong>{status.label}</strong>
      </span>
      <span className="org-workspace-live__meta">
        <span className="org-workspace-live__label">운영체제</span>{" "}
        <span>{osLabel}</span>
      </span>
      <span className="org-workspace-live__meta">
        <span className="org-workspace-live__label">버전</span>{" "}
        <span>{version}</span>
      </span>
    </div>
  );
}
