import { useEffect, useId, useRef, useState } from "react";
import { IconChevron, IconInfo, IconRefresh, IconWarn } from "../../Icons.tsx";
import type { DeviceRecord, DeviceRow } from "../contracts.ts";
import "./deviceDiagnostics.css";

export type TelemetryRoute = "direct" | "relay";
export type TelemetryPairing = "paired" | "unpaired";
export type TelemetryAuth = "verified" | "expired" | "pending";
export type TelemetryErrorCode = "update-failed" | "policy-mismatch" | "permission-required" | "disk-low";

export interface TelemetryDisk {
  readonly totalBytes: number;
  readonly freeBytes: number;
}

export interface TelemetryHistoryItem {
  readonly at: number;
  readonly event: string;
  readonly version: number | null;
  readonly changedKeys: readonly string[];
  readonly changedPermissions?: readonly PermissionKey[];
  readonly requestedVersion?: number | null;
  readonly appliedVersion?: number | null;
}

export interface Telemetry {
  readonly id: string;
  readonly generation: number | null;
  readonly observedAt: number | null;
  readonly stale: boolean;
  readonly disk: TelemetryDisk | null;
  readonly route: TelemetryRoute | null;
  readonly rttMs: number | null;
  readonly pairing: TelemetryPairing | null;
  readonly auth: TelemetryAuth | null;
  readonly error: TelemetryErrorCode | null;
  readonly version: number | null;
  readonly permissions: Readonly<Record<string, boolean>> | null;
  readonly appliedVersion: number | null;
  readonly history: readonly TelemetryHistoryItem[];
}

export type PermissionKey = "desktop" | "virtualDisplay" | "window" | "terminal" | "fileTransfer" | "privacy" | "requireOtp";

export const PERMISSION_KEYS: readonly PermissionKey[] = [
  "desktop",
  "virtualDisplay",
  "window",
  "terminal",
  "fileTransfer",
  "privacy",
  "requireOtp",
];

const PERMISSION_KEY_SET: ReadonlySet<string> = new Set(PERMISSION_KEYS);

export const INITIAL_POLICY_DRAFT: Readonly<Record<PermissionKey, boolean>> = {
  desktop: false,
  virtualDisplay: false,
  window: false,
  terminal: false,
  fileTransfer: false,
  privacy: true,
  requireOtp: true,
};

export type DiagnosticsError =
  | { readonly kind: "unsupported" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "conflict" }
  | { readonly kind: "network" }
  | { readonly kind: "invalid" }
  | { readonly kind: "http"; readonly status: number };

export type PermissionPending = { readonly key: PermissionKey; readonly next: boolean };

export type PermissionNotice =
  | { readonly kind: "conflict" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "invalid" }
  | { readonly kind: "error"; readonly status: number | null };

export type PermissionEvidence = "unavailable" | "stale" | "applied" | "pending" | "unconfirmed";

type HostWarning = {
  readonly id: string;
  readonly tone: "warn" | "danger";
  readonly title: string;
  readonly detail: string | null;
  readonly recommendation: string;
};

const PERMISSION_LABELS: Readonly<Record<PermissionKey, { readonly en: string; readonly ko: string }>> = {
  desktop: { en: "Desktop control", ko: "데스크톱 제어" },
  virtualDisplay: { en: "Virtual display", ko: "가상 디스플레이" },
  window: { en: "Window control", ko: "창 제어" },
  terminal: { en: "Terminal", ko: "터미널" },
  fileTransfer: { en: "File transfer", ko: "파일 전송" },
  privacy: { en: "Privacy mode", ko: "개인정보 보호 모드" },
  requireOtp: { en: "Require OTP", ko: "OTP 필수" },
};

const GAUGE_SEGMENTS = 24;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isVersionNumber = (value: unknown): value is number =>
  isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0;

export function parseTelemetry(raw: unknown, expectedId: string): Telemetry | null {
  if (!isObject(raw)) return null;
  if (typeof raw.id !== "string" || raw.id !== expectedId) return null;
  if (typeof raw.stale !== "boolean") return null;
  const generation: number | null =
    raw.generation === null || raw.generation === undefined
      ? null
      : isFiniteNumber(raw.generation) ? raw.generation : null;
  if (raw.generation !== null && raw.generation !== undefined && generation === null) return null;
  const version: number | null =
    raw.version === null || raw.version === undefined
      ? null
      : isFiniteNumber(raw.version) ? raw.version : null;
  if (raw.version !== null && raw.version !== undefined && version === null) return null;

  let disk: TelemetryDisk | null = null;
  if (raw.disk !== null && raw.disk !== undefined) {
    if (!isObject(raw.disk)) return null;
    const totalBytes = raw.disk.totalBytes;
    const freeBytes = raw.disk.freeBytes;
    if (!isFiniteNumber(totalBytes) || !isFiniteNumber(freeBytes)) return null;
    disk = { totalBytes, freeBytes };
  }

  let permissions: Record<string, boolean> | null = null;
  if (raw.permissions !== null && raw.permissions !== undefined) {
    if (!isObject(raw.permissions)) return null;
    const next: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(raw.permissions)) {
      if (typeof value === "boolean") next[key] = value;
    }
    permissions = next;
  }

  const observedAt = isFiniteNumber(raw.observedAt) ? raw.observedAt : null;
  const route = raw.route === "direct" || raw.route === "relay" ? raw.route : null;
  const rttMs = isFiniteNumber(raw.rttMs) && raw.rttMs >= 0 ? raw.rttMs : null;
  const pairing = raw.pairing === "paired" || raw.pairing === "unpaired" ? raw.pairing : null;
  const auth = raw.auth === "verified" || raw.auth === "expired" || raw.auth === "pending" ? raw.auth : null;
  const error: TelemetryErrorCode | null =
    raw.error === "update-failed" || raw.error === "policy-mismatch" || raw.error === "permission-required" || raw.error === "disk-low"
      ? raw.error : null;
  const appliedVersion = isFiniteNumber(raw.appliedVersion) ? raw.appliedVersion : null;

  const history: TelemetryHistoryItem[] = [];
  if (Array.isArray(raw.history)) {
    for (const item of raw.history) {
      if (!isObject(item) || !isFiniteNumber(item.at) || typeof item.event !== "string") continue;
      const itemVersion = isFiniteNumber(item.version) ? item.version : null;
      const changedRaw: readonly unknown[] = Array.isArray(item.changed) ? item.changed
        : Array.isArray(item.changedKeys) ? item.changedKeys
          : Array.isArray(item.keys) ? item.keys
            : [];
      const changedKeys = changedRaw.filter((key): key is string => typeof key === "string");
      const changedPermissionsRaw: readonly unknown[] = Array.isArray(item.changedPermissions) ? item.changedPermissions : [];
      const changedPermissions = changedPermissionsRaw.filter(
        (key): key is PermissionKey => typeof key === "string" && PERMISSION_KEY_SET.has(key),
      );
      const requestedVersion = isVersionNumber(item.requestedVersion) ? item.requestedVersion : null;
      const appliedVersion = isVersionNumber(item.appliedVersion) ? item.appliedVersion : null;
      history.push({
        at: item.at,
        event: item.event,
        version: itemVersion,
        changedKeys,
        changedPermissions,
        requestedVersion,
        appliedVersion,
      });
    }
  }

  return {
    id: raw.id,
    generation,
    observedAt,
    stale: raw.stale,
    disk,
    route,
    rttMs,
    pairing,
    auth,
    error,
    version,
    permissions,
    appliedVersion,
    history,
  };
}

export function diskUsage(disk: TelemetryDisk | null): { total: number; free: number; used: number; pct: number } | null {
  if (!disk) return null;
  if (!Number.isFinite(disk.totalBytes) || !Number.isFinite(disk.freeBytes) || disk.totalBytes <= 0 || disk.freeBytes < 0) return null;
  const free = Math.min(disk.freeBytes, disk.totalBytes);
  const used = disk.totalBytes - free;
  return { total: disk.totalBytes, free, used, pct: (used / disk.totalBytes) * 100 };
}

export function formatBytes(value: number, locale: string): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(amount)} ${units[unit]}`;
}

function formatMetric(value: number, locale: string, digits = 1): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
}

function formatPercent(value: number, locale: string): string {
  return `${formatMetric(value, locale, 1)}%`;
}

function isoTime(at: number | null): string | undefined {
  if (at === null || !Number.isFinite(at)) return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function formatEpoch(at: number | null, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  if (at === null || !Number.isFinite(at)) return l("Time not reported", "시각 미보고");
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return l("Time not reported", "시각 미보고");
  return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date);
}

function formatIso(value: string | null, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  if (!value) return l("Not recorded", "기록 없음");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(new Date(parsed));
}

function redactSecrets(value: string): string {
  return value
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization)\s*([:=])\s*("[^"]*"|'[^']*'|\S+)/gi, "$1$2[redacted]");
}

function hostWarnings(device: DeviceRow, telemetry: Telemetry, ko: boolean): HostWarning[] {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const locale = ko ? "ko-KR" : "en-US";
  const warnings: HostWarning[] = [];
  const add = (warning: HostWarning) => { warnings.push(warning); };

  if (telemetry.stale && telemetry.observedAt !== null) {
    add({
      id: "stale",
      tone: "warn",
      title: l("Telemetry may be out of date", "진단 정보가 오래되었을 수 있습니다"),
      detail: l(`Last observed ${formatEpoch(telemetry.observedAt, ko)}.`, `마지막 관측 ${formatEpoch(telemetry.observedAt, ko)}.`),
      recommendation: l("Recheck to pull the latest host telemetry before relying on these values.", "이 값을 신뢰하기 전에 다시 확인하여 최신 호스트 진단 정보를 불러오세요."),
    });
  }

  switch (telemetry.error) {
    case "update-failed":
      add({
        id: "update-failed",
        tone: "danger",
        title: l("Last update failed", "마지막 업데이트 실패"),
        detail: null,
        recommendation: l("Check free disk space and OS permissions on the device, then retry the update from the device or deployment.", "기기의 여유 디스크 공간과 OS 권한을 확인한 뒤 기기 또는 배포에서 업데이트를 다시 시도하세요."),
      });
      break;
    case "policy-mismatch":
      add({
        id: "policy-mismatch",
        tone: "danger",
        title: l("Policy mismatch", "정책 불일치"),
        detail: null,
        recommendation: l("The applied policy on the device differs from the assigned policy. Reload or redeploy the policy, then recheck.", "기기에 적용된 정책이 할당된 정책과 다릅니다. 정책을 다시 불러오거나 재배포한 뒤 다시 확인하세요."),
      });
      break;
    case "permission-required":
      add({
        id: "permission-required",
        tone: "warn",
        title: l("Permission required", "권한 필요"),
        detail: null,
        recommendation: l("Grant the required operating-system permission on the device, then recheck.", "기기에서 필요한 OS 권한을 허용한 뒤 다시 확인하세요."),
      });
      break;
    case "disk-low":
      add({
        id: "disk-low",
        tone: "warn",
        title: l("Low disk space reported", "디스크 공간 부족 보고됨"),
        detail: null,
        recommendation: l("Free disk space on the device before updating or transferring files.", "업데이트나 파일 전송 전에 기기의 디스크 공간을 확보하세요."),
      });
      break;
    case null:
      break;
  }

  if (telemetry.auth === "expired") {
    add({
      id: "auth-expired",
      tone: "danger",
      title: l("Authentication expired", "인증이 만료되었습니다"),
      detail: null,
      recommendation: l("Re-authenticate the device, then recheck.", "기기를 다시 인증한 뒤 다시 확인하세요."),
    });
  } else if (telemetry.auth === "pending") {
    add({
      id: "auth-pending",
      tone: "warn",
      title: l("Authentication pending", "인증 대기 중"),
      detail: null,
      recommendation: l("Complete authentication on the device, then recheck.", "기기에서 인증을 완료한 뒤 다시 확인하세요."),
    });
  }

  if (telemetry.pairing === "unpaired") {
    add({
      id: "unpaired",
      tone: "warn",
      title: l("Device is not paired", "기기가 페어링되지 않았습니다"),
      detail: null,
      recommendation: l("Pair the device from the device or re-enroll it in the organization.", "기기에서 페어링하거나 조직에 다시 등록하세요."),
    });
  }

  const disk = diskUsage(telemetry.disk);
  if (disk && disk.pct > 90 && telemetry.error !== "disk-low") {
    add({
      id: "disk-derived",
      tone: "warn",
      title: l("Less than 10% disk free", "디스크 여유 공간 10% 미만"),
      detail: l(`${formatBytes(disk.free, locale)} free of ${formatBytes(disk.total, locale)} (${formatPercent(disk.pct, locale)} used).`, `${formatBytes(disk.total, locale)} 중 ${formatBytes(disk.free, locale)} 여유 (${formatPercent(disk.pct, locale)} 사용).`),
      recommendation: l("Free disk space on the device before updating or transferring files.", "업데이트나 파일 전송 전에 기기의 디스크 공간을 확보하세요."),
    });
  }

  if (device.versionTarget?.state === "below") {
    const target = device.versionTarget.target;
    add({
      id: "version-below",
      tone: "warn",
      title: l("Version below target", "목표 버전 미달"),
      detail: target ? l(`Installed ${device.version}; target ${target}.`, `설치 ${device.version}; 목표 ${target}.`) : l(`Installed ${device.version}.`, `설치 ${device.version}.`),
      recommendation: target ? l(`Update the device to version ${target}.`, `기기를 버전 ${target}(으)로 업데이트하세요.`) : l("Update the device to the configured target version.", "기기를 설정된 목표 버전으로 업데이트하세요."),
    });
  }

  if (telemetry.version !== null && (telemetry.permissions !== null || telemetry.appliedVersion !== null)) {
    if (telemetry.appliedVersion === null) {
      add({
        id: "permissions-unconfirmed",
        tone: "warn",
        title: l("Applied permission version not reported", "적용 권한 버전 미보고"),
        detail: l(`Requested version ${telemetry.version}.`, `요청 버전 ${telemetry.version}.`),
        recommendation: l("Do not treat permission changes as applied until the device reports an applied version.", "기기가 적용 버전을 보고할 때까지 권한 변경을 적용된 것으로 간주하지 마세요."),
      });
    } else if (telemetry.appliedVersion !== telemetry.version) {
      add({
        id: "permissions-pending",
        tone: "warn",
        title: l("Permission changes pending", "권한 변경 적용 대기"),
        detail: l(`Requested version ${telemetry.version}; applied version ${telemetry.appliedVersion}.`, `요청 버전 ${telemetry.version}; 적용 버전 ${telemetry.appliedVersion}.`),
        recommendation: l("Wait for the device to apply the requested permission version before relying on the changes.", "변경 사항을 신뢰하기 전에 기기가 요청한 권한 버전을 적용할 때까지 기다리세요."),
      });
    }
  }

  return warnings;
}

type RiskIssue = {
  readonly id: string;
  readonly tone: "warn" | "danger";
  readonly title: string;
  readonly detail: string | null;
  readonly recommendation: string;
};

export function RiskCard({ device, record, telemetry, loading, error, outage, ko }: {
  readonly device: DeviceRow;
  readonly record: DeviceRecord;
  readonly telemetry: Telemetry | null;
  readonly loading: boolean;
  readonly error: DiagnosticsError | null;
  readonly outage: boolean;
  readonly ko: boolean;
}) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const issues: RiskIssue[] = [];
  const add = (issue: RiskIssue) => { issues.push(issue); };

  if (outage) add({
    id: "outage",
    tone: "danger",
    title: l("Collection outage", "수집 장애"),
    detail: null,
    recommendation: l("Reports are not being collected from this device, so its status may be out of date.", "이 기기에서 보고를 수집하지 않고 있어 상태가 최신이 아닐 수 있습니다."),
  });
  if (device.reportSuspended) add({
    id: "suspended",
    tone: "warn",
    title: l("Reporting suspended", "보고 중지"),
    detail: null,
    recommendation: l("Resume reporting to refresh device status.", "보고를 재개해 기기 상태를 새로 고치세요."),
  });
  if (device.reportState === "delayed") add({
    id: "delayed",
    tone: "warn",
    title: l("Reports are delayed", "보고 지연"),
    detail: null,
    recommendation: l("Check connectivity and recheck to confirm the device is reporting.", "연결 상태를 확인하고 다시 확인하여 기기가 보고 중인지 점검하세요."),
  });
  else if (device.reportState === "long-unreported") add({
    id: "long-unreported",
    tone: "danger",
    title: l("Long unreported", "장기 미보고"),
    detail: null,
    recommendation: l("Check connectivity and recheck; the device has not reported recently.", "연결 상태를 확인하고 다시 확인하세요. 기기가 최근에 보고하지 않았습니다."),
  });
  else if (device.reportState === "never-reported") add({
    id: "never-reported",
    tone: "warn",
    title: l("Never reported", "보고 이력 없음"),
    detail: null,
    recommendation: l("Confirm the device is enrolled and able to reach the server.", "기기가 등록되어 서버에 연결할 수 있는지 확인하세요."),
  });
  if (record.lastError.kind === "observed" && record.lastError.value) add({
    id: "last-error",
    tone: "warn",
    title: record.lastError.value.message,
    detail: l("Last error", "마지막 오류"),
    recommendation: record.lastError.value.nextStep,
  });

  if (telemetry) {
    for (const warning of hostWarnings(device, telemetry, ko)) {
      add({ id: `host:${warning.id}`, tone: warning.tone, title: warning.title, detail: warning.detail, recommendation: warning.recommendation });
    }
  } else if (device.versionTarget?.state === "below") {
    const target = device.versionTarget.target;
    add({
      id: "version-below",
      tone: "warn",
      title: l("Version below target", "목표 버전 미달"),
      detail: target ? l(`Installed ${device.version}; target ${target}.`, `설치 ${device.version}; 목표 ${target}.`) : l(`Installed ${device.version}.`, `설치 ${device.version}.`),
      recommendation: target ? l(`Update the device to version ${target}.`, `기기를 버전 ${target}(으)로 업데이트하세요.`) : l("Update the device to the configured target version.", "기기를 설정된 목표 버전으로 업데이트하세요."),
    });
  }

  const tone: "danger" | "warn" | "ok" | "neutral" =
    issues.some((item) => item.tone === "danger") ? "danger"
      : issues.length > 0 ? "warn"
        : telemetry && telemetry.observedAt !== null && !telemetry.stale && !loading && !error ? "ok"
          : "neutral";

  const headline = tone === "danger" ? l("Needs attention", "조치가 필요합니다")
    : tone === "warn" ? l("Risk signals detected", "위험 신호가 감지되었습니다")
      : tone === "ok" ? l("No active risk signals reported", "보고된 활성 위험 신호가 없습니다")
        : loading ? l("Checking host diagnostics…", "호스트 진단 확인 중…")
          : l("Limited risk information", "위험 정보 일부만 확인됨");

  const subline = tone === "danger" ? l("Review these signals before starting remote support.", "원격 지원을 시작하기 전에 다음 신호를 확인하세요.")
    : tone === "warn" ? l("Some signals need attention. Details are listed below.", "일부 신호를 확인해야 합니다. 자세한 내용은 아래에 있습니다.")
      : tone === "ok" ? l("Report status and reported host telemetry show no active risk signals.", "보고 상태와 보고된 호스트 진단에 활성 위험 신호가 없습니다.")
        : loading ? l("Host telemetry is still loading; this summary only reflects report status so far.", "호스트 진단을 불러오는 중입니다. 현재 요약은 보고 상태만 반영합니다.")
          : telemetry ? l("Host telemetry has no observation time yet; treat these values as unknown.", "호스트 진단의 관측 시각이 아직 없습니다. 값을 알 수 없는 상태로 간주하세요.")
            : error?.kind === "unsupported"
              ? l("Host telemetry is not available from this server; only report status is reflected.", "이 서버에서는 호스트 진단을 제공하지 않습니다. 보고 상태만 반영합니다.")
              : l("Host telemetry is unavailable; only report status is reflected in this summary.", "호스트 진단 정보를 확인할 수 없습니다. 이 요약은 보고 상태만 반영합니다.");

  const primary = issues.find((item) => item.tone === "danger") ?? issues[0] ?? null;
  const rest = primary ? issues.filter((item) => item !== primary) : [];

  return (
    <section className={`rc-risk rc-risk-${tone}`} aria-label={l("Risk summary", "위험 요약")}>
      <div className="rc-risk-head">
        <span className="rc-risk-icon" aria-hidden="true">{tone === "danger" || tone === "warn" ? <IconWarn size={16} /> : <IconInfo size={16} />}</span>
        <div className="rc-risk-copy">
          {primary ? (
            <>
              <span className="rc-sr-only">{headline}</span>
              <strong>{primary.title}</strong>
              {primary.detail && <p className="rc-risk-detail">{primary.detail}</p>}
              <p className="rc-risk-rec">{primary.recommendation}</p>
            </>
          ) : (
            <>
              <strong>{headline}</strong>
              <p>{subline}</p>
            </>
          )}
        </div>
      </div>
      {rest.length > 0 && (
        <ul className="rc-risk-list">
          {rest.map((item) => (
            <li key={item.id} className={item.tone === "danger" ? "is-danger" : "is-warn"}>{item.title}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function diagnosticsErrorCopy(error: DiagnosticsError, ko: boolean): { readonly title: string; readonly body: string; readonly retry: boolean } {
  const l = (en: string, kor: string) => (ko ? kor : en);
  switch (error.kind) {
    case "unsupported":
      return {
        title: l("Host telemetry not available", "호스트 진단 정보 없음"),
        body: l("This server does not provide host diagnostics for this device. Report status and history remain available.", "이 서버는 이 기기의 호스트 진단 정보를 제공하지 않습니다. 보고 상태와 이력은 계속 확인할 수 있습니다."),
        retry: false,
      };
    case "forbidden":
      return {
        title: l("Host telemetry access denied", "호스트 진단 접근 거부"),
        body: l("This account cannot read host telemetry for this device.", "이 계정은 이 기기의 호스트 진단 정보를 읽을 수 없습니다."),
        retry: true,
      };
    case "unauthorized":
      return {
        title: l("Session cannot read host telemetry", "세션에서 호스트 진단을 읽을 수 없음"),
        body: l("Your session may have expired or been revoked. Recheck or refresh your session.", "세션이 만료되었거나 해제되었을 수 있습니다. 다시 확인하거나 세션을 새로고침하세요."),
        retry: true,
      };
    case "conflict":
      return {
        title: l("Session scope changed", "세션 범위 변경됨"),
        body: l("The session scope changed before host telemetry loaded. Recheck to request the current scope.", "호스트 진단을 불러오기 전에 세션 범위가 변경되었습니다. 다시 확인하여 현재 범위를 요청하세요."),
        retry: true,
      };
    case "network":
      return {
        title: l("Could not load host diagnostics", "호스트 진단을 불러오지 못함"),
        body: l("Could not reach the server. Check the connection and retry.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요."),
        retry: true,
      };
    case "invalid":
      return {
        title: l("Unrecognized host diagnostics", "알 수 없는 호스트 진단 형식"),
        body: l("The server returned host telemetry in an unrecognized format. Recheck to try again.", "서버가 알 수 없는 형식의 호스트 진단 정보를 반환했습니다. 다시 확인해 주세요."),
        retry: true,
      };
    case "http":
      return {
        title: l("Host diagnostics request failed", "호스트 진단 요청 실패"),
        body: l(`The telemetry request failed (${error.status}).`, `진단 요청에 실패했습니다 (${error.status}).`),
        retry: true,
      };
  }
}

export function DeviceDiagnostics({ device, telemetry, loading, error, ko, onRetry, showWarnings = true }: {
  readonly device: DeviceRow;
  readonly telemetry: Telemetry | null;
  readonly loading: boolean;
  readonly error: DiagnosticsError | null;
  readonly ko: boolean;
  readonly onRetry: () => void;
  readonly showWarnings?: boolean;
}) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const locale = ko ? "ko-KR" : "en-US";
  const disk = telemetry ? diskUsage(telemetry.disk) : null;
  const filled = disk ? Math.min(GAUGE_SEGMENTS, Math.max(disk.used > 0 ? 1 : 0, Math.round((disk.pct / 100) * GAUGE_SEGMENTS))) : 0;
  const permissionsEvidence = telemetry ? permissionEvidence(telemetry) : "unavailable";
  const appliedText = telemetry
    ? telemetry.appliedVersion === null
      ? l("Not reported", "미보고")
      : telemetry.version === null
        ? `v${telemetry.appliedVersion}`
        : telemetry.appliedVersion === telemetry.version
          ? `v${telemetry.appliedVersion}`
          : l(`v${telemetry.appliedVersion} (pending)`, `v${telemetry.appliedVersion} (대기)`)
    : l("Not reported", "미보고");
  const pairingText = telemetry?.pairing === "paired" ? l("Paired", "페어링됨")
    : telemetry?.pairing === "unpaired" ? l("Unpaired", "페어링 안 됨")
      : l("Not reported", "미보고");
  const authText = telemetry?.auth === "verified" ? l("Verified", "인증됨")
    : telemetry?.auth === "expired" ? l("Expired", "만료됨")
      : telemetry?.auth === "pending" ? l("Pending", "대기 중")
        : l("Not reported", "미보고");
  const routeText = telemetry?.route === "direct" ? l("Direct", "직접 연결")
    : telemetry?.route === "relay" ? l("Relay", "릴레이")
      : l("Not reported", "미보고");
  const rttText = telemetry?.rttMs !== null && telemetry?.rttMs !== undefined
    ? `${formatMetric(telemetry.rttMs, locale)} ms`
    : l("Not reported", "미보고");
  const observedText = telemetry?.observedAt !== null && telemetry?.observedAt !== undefined
    ? formatEpoch(telemetry.observedAt, ko)
    : l("Not reported", "미보고");
  const warnings = telemetry ? hostWarnings(device, telemetry, ko) : [];
  const errorCopy = error ? diagnosticsErrorCopy(error, ko) : null;
  const appliedTone = telemetry
    && telemetry.version !== null
    && telemetry.appliedVersion !== null
    && telemetry.appliedVersion !== telemetry.version
    ? "is-warn" : "";
  const neverObserved = telemetry !== null && telemetry.observedAt === null;
  const chipClass = telemetry === null ? "" : neverObserved ? " is-unknown" : telemetry.stale ? " is-stale" : "";
  const chipText = telemetry === null ? "" : neverObserved ? l("Unknown", "알 수 없음") : telemetry.stale ? l("Stale", "오래됨") : l("Reported", "보고됨");
  const generationText = telemetry?.generation === null || telemetry?.generation === undefined
    ? l("Not reported", "미보고") : String(telemetry.generation);
  const requestedVersionText = telemetry?.version === null || telemetry?.version === undefined
    ? l("Not reported", "미보고") : `v${telemetry.version}`;
  const hasConnection = telemetry !== null && (telemetry.route !== null || telemetry.rttMs !== null);

  return (
    <section className="rc-diag" aria-label={l("Host diagnostics", "호스트 진단")}>
      <div className="rc-diag-head">
        <h3>{l("Host diagnostics", "호스트 진단")}</h3>
        {telemetry && (
          <span className={`rc-diag-chip${chipClass}`}>{chipText}</span>
        )}
      </div>

      {loading && (
        <div className="rc-diag-state" role="status">
          <IconRefresh size={16} />
          <span>{l("Loading host diagnostics…", "호스트 진단 정보 불러오는 중…")}</span>
        </div>
      )}

      {!loading && errorCopy && (
        <div className={`rc-diag-state rc-diag-error${error?.kind === "unsupported" ? " is-muted" : ""}`} role={error?.kind === "unsupported" ? "note" : "alert"}>
          {error?.kind === "unsupported" ? <IconInfo size={16} /> : <IconWarn size={16} />}
          <div>
            <strong>{errorCopy.title}</strong>
            <p>{errorCopy.body}</p>
            {errorCopy.retry && (
              <button className="rc-diag-retry" type="button" onClick={onRetry}>
                <IconRefresh size={13} /> {l("Retry telemetry", "진단 다시 시도")}
              </button>
            )}
          </div>
        </div>
      )}

      {!loading && !errorCopy && !telemetry && (
        <p className="rc-diag-muted">{l("No host diagnostics reported.", "보고된 호스트 진단 정보가 없습니다.")}</p>
      )}

      {!loading && !errorCopy && telemetry && (
        <>
          <p className="rc-diag-observed">
            <span>{l("Observed", "관측 시각")}</span>
            <time dateTime={isoTime(telemetry.observedAt)}>
              {neverObserved ? l("Never observed", "관측 없음") : observedText}
            </time>
          </p>

          <div className="rc-diag-block">
            <div className="rc-diag-block-head">
              <h4>{l("Disk", "디스크")}</h4>
              {disk && (
                <span className={`rc-diag-disk-pct${disk.pct > 90 ? " is-low" : ""}`}>
                  {formatPercent(disk.pct, locale)} {l("used", "사용")}
                  <span className="rc-diag-disk-free"> · <span>{formatBytes(disk.free, locale)}</span> {l("free", "여유")}</span>
                </span>
              )}
            </div>
            {disk ? (
              <>
                <div
                  className="rc-diag-gauge"
                  role="meter"
                  aria-label={l("Disk usage", "디스크 사용량")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Number(disk.pct.toFixed(1))}
                  aria-valuetext={`${formatPercent(disk.pct, locale)} ${l("used", "사용")}, ${formatBytes(disk.free, locale)} ${l("free", "여유")}`}
                >
                  {Array.from({ length: GAUGE_SEGMENTS }, (_, index) => (
                    <span key={index} className={index < filled ? "is-used" : undefined} aria-hidden="true" />
                  ))}
                </div>
                <dl className="rc-diag-disk-nums">
                  <div><dt>{l("Used", "사용")}</dt><dd>{formatBytes(disk.used, locale)}</dd></div>
                  <div><dt>{l("Free", "여유")}</dt><dd>{formatBytes(disk.free, locale)}</dd></div>
                  <div><dt>{l("Total", "전체")}</dt><dd>{formatBytes(disk.total, locale)}</dd></div>
                </dl>
              </>
            ) : (
              <p className="rc-diag-muted">
                {telemetry.disk === null
                  ? l("Disk usage was not reported.", "디스크 사용량이 보고되지 않았습니다.")
                  : l("Reported disk capacity is zero or invalid, so usage cannot be calculated.", "보고된 디스크 용량이 0이거나 잘못되어 사용량을 계산할 수 없습니다.")}
              </p>
            )}
          </div>
        </>
      )}

      <dl className="rc-diag-list">
        <div className="rc-diag-kv"><dt>{l("Current version", "현재 버전")}</dt><dd>{device.lastReportAt === null && device.version === "미보고" ? l("Not reported", "미보고") : device.version}</dd></div>
        <div className="rc-diag-kv"><dt>{l("Target version", "목표 버전")}</dt><dd>{device.versionTarget?.target ?? l("Not set", "미설정")}</dd></div>
        <div className="rc-diag-kv"><dt>{l("Last report", "마지막 보고")}</dt><dd>{formatIso(device.lastReportAt, ko)}</dd></div>
        <div className={`rc-diag-kv${telemetry?.pairing === "unpaired" ? " is-warn" : ""}`}><dt>{l("Pairing", "페어링")}</dt><dd>{telemetry ? pairingText : l("Not reported", "미보고")}</dd></div>
        <div className={`rc-diag-kv${telemetry?.auth === "expired" ? " is-danger" : telemetry?.auth === "pending" ? " is-warn" : ""}`}><dt>{l("Authentication", "인증")}</dt><dd>{telemetry ? authText : l("Not reported", "미보고")}</dd></div>
        <div className="rc-diag-kv">
          <dt>{l("Connection", "연결")}</dt>
          <dd>
            {hasConnection && telemetry ? (
              <>
                <span>{routeText}</span>
                <span className="rc-diag-sep" aria-hidden="true"> · </span>
                <span>RTT <span>{rttText}</span></span>
              </>
            ) : (
              <span>{l("Not reported", "미보고")}</span>
            )}
          </dd>
        </div>
        <div className={`rc-diag-kv rc-diag-kv-foot${appliedTone}`}>
          <dt>{l("Registration generation", "등록 세대")}</dt>
          <dd>
            <span>{generationText}</span>
            <span className="rc-diag-sep" aria-hidden="true"> · </span>
            <span>{l("Requested", "요청")} {requestedVersionText}</span>
            <span className="rc-diag-sep" aria-hidden="true"> · </span>
            <span>{l("Applied", "적용")} {appliedText}{permissionsEvidence !== "unavailable" ? ` · ${permissionEvidenceLabel(permissionsEvidence, ko)}` : ""}</span>
          </dd>
        </div>
      </dl>

      {!loading && !errorCopy && telemetry && showWarnings && (
        <div className="rc-diag-warnings" aria-label={l("Warnings and recommendations", "경고 및 권장 조치")}>
          <h4>{l("Warnings & recommendations", "경고 및 권장 조치")}</h4>
          {warnings.length === 0 ? (
            <p className="rc-diag-muted">{l("No host-reported warnings.", "호스트가 보고한 경고가 없습니다.")}</p>
          ) : (
            <ul className="rc-diag-warning-list">
              {warnings.map((warning) => (
                <li key={warning.id} className={`rc-diag-warning rc-diag-warning-${warning.tone}`}>
                  <IconWarn size={15} />
                  <div>
                    <strong>{warning.title}</strong>
                    {warning.detail && <p className="rc-diag-detail">{warning.detail}</p>}
                    <p className="rc-diag-rec"><span>{l("Recommendation", "권장 조치")}</span>{warning.recommendation}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function permissionEvidence(telemetry: Telemetry | null): PermissionEvidence {
  if (!telemetry || telemetry.permissions === null || telemetry.version === null) return "unavailable";
  if (!PERMISSION_KEYS.some((key) => typeof telemetry.permissions?.[key] === "boolean")) return "unavailable";
  if (telemetry.stale) return "stale";
  if (telemetry.appliedVersion === null) return "unconfirmed";
  return telemetry.appliedVersion === telemetry.version ? "applied" : "pending";
}

function permissionEvidenceLabel(evidence: PermissionEvidence, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  switch (evidence) {
    case "applied": return l("Applied", "적용됨");
    case "pending": return l("Pending", "적용 대기");
    case "unconfirmed": return l("Not confirmed", "적용 미확인");
    case "stale": return l("Stale", "오래됨");
    case "unavailable": return l("Unavailable", "확인 불가");
  }
}

function noticeCopy(notice: PermissionNotice, ko: boolean): { readonly text: string; readonly risky: boolean } {
  const l = (en: string, kor: string) => (ko ? kor : en);
  switch (notice.kind) {
    case "conflict":
      return { text: l("Permissions changed elsewhere. The latest state was reloaded.", "다른 곳에서 권한이 변경되었습니다. 최신 상태를 다시 불러왔습니다."), risky: false };
    case "unsupported":
      return { text: l("Permission updates are not supported by this server.", "이 서버에서는 권한 업데이트를 지원하지 않습니다."), risky: true };
    case "forbidden":
      return { text: l("You do not have permission to change device permissions.", "기기 권한을 변경할 권한이 없습니다."), risky: true };
    case "unauthorized":
      return { text: l("Your session cannot change permissions. Recheck or refresh your session.", "세션에서 권한을 변경할 수 없습니다. 다시 확인하거나 세션을 새로고침하세요."), risky: true };
    case "invalid":
      return { text: l("The server returned an unrecognized permission state. Recheck before changing permissions.", "서버가 알 수 없는 권한 상태를 반환했습니다. 변경 전에 다시 확인하세요."), risky: true };
    case "error":
      return {
        text: notice.status === null
          ? l("Permission update failed. Check the connection and recheck before retrying.", "권한 업데이트에 실패했습니다. 연결을 확인하고 다시 확인한 뒤 재시도하세요.")
          : l(`Permission update failed (${notice.status}). Recheck before retrying.`, `권한 업데이트에 실패했습니다 (${notice.status}). 다시 확인한 뒤 재시도하세요.`),
        risky: true,
      };
  }
}

export function PermissionControls({ telemetry, loading, error, ko, admin, saving, pending, notice, onRequest, onConfirm, onCancel }: {
  readonly telemetry: Telemetry | null;
  readonly loading: boolean;
  readonly error: DiagnosticsError | null;
  readonly ko: boolean;
  readonly admin: boolean;
  readonly saving: boolean;
  readonly pending: PermissionPending | null;
  readonly notice: PermissionNotice | null;
  readonly onRequest: (key: PermissionKey, next: boolean) => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const permissions = telemetry?.permissions ?? null;
  const hasPermissionData = permissions !== null && PERMISSION_KEYS.some((key) => typeof permissions?.[key] === "boolean");
  const evidence = permissionEvidence(telemetry);
  const isDraft = admin
    && telemetry !== null
    && error === null
    && !telemetry.stale
    && telemetry.generation !== null
    && permissions === null;
  const draftPreview: Readonly<Record<PermissionKey, boolean>> = isDraft && pending
    ? { ...INITIAL_POLICY_DRAFT, [pending.key]: pending.next }
    : INITIAL_POLICY_DRAFT;
  const evidenceLabel = loading && !telemetry
    ? l("Checking", "확인 중")
    : isDraft
      ? l("Initial draft", "초기 초안")
      : permissionEvidenceLabel(evidence, ko);

  useEffect(() => {
    if (pending) confirmRef.current?.focus({ preventScroll: true });
  }, [pending]);

  const mutationUnsupported = notice?.kind === "unsupported" || notice?.kind === "forbidden";
  const baseDisabled = !admin || saving || loading || error !== null || telemetry === null || telemetry.stale || telemetry.generation === null || (!hasPermissionData && !isDraft) || mutationUnsupported;
  const pendingLabel = pending ? PERMISSION_LABELS[pending.key][ko ? "ko" : "en"] : "";
  const requestedVersionText = telemetry?.version === null || telemetry?.version === undefined
    ? l("not reported", "미보고")
    : `v${telemetry.version}`;
  const appliedVersionText = telemetry?.appliedVersion === null || telemetry?.appliedVersion === undefined
    ? l("not reported", "미보고")
    : `v${telemetry.appliedVersion}`;

  let evidenceBanner: string | null = null;
  if (loading && !telemetry) evidenceBanner = l("Checking permission state…", "권한 상태 확인 중…");
  else if (telemetry && isDraft) evidenceBanner = l("Initial policy draft. The device has not reported a permission policy. These restrictive defaults are a draft for the first save — not reported or effective until the device confirms version 0.", "초기 정책 초안입니다. 기기가 권한 정책을 보고하지 않았습니다. 이 제한적 기본값은 첫 저장을 위한 초안이며, 기기가 버전 0을 확인하기 전까지 보고되거나 적용된 값이 아닙니다.");
  else if (telemetry && !hasPermissionData) evidenceBanner = l("The device did not report permission switches.", "기기가 권한 스위치를 보고하지 않았습니다.");
  else if (telemetry && evidence === "stale") evidenceBanner = l("Showing stale permission state. Values reflect the last reported telemetry, and changes are disabled.", "오래된 권한 상태입니다. 마지막으로 보고된 진단 값을 표시하며 변경은 비활성화됩니다.");
  else if (telemetry && evidence === "unconfirmed") evidenceBanner = l(`Requested version ${requestedVersionText}. The device has not reported an applied version, so application is not confirmed.`, `요청 버전 ${requestedVersionText}. 기기가 적용 버전을 보고하지 않아 적용 여부가 확인되지 않았습니다.`);
  else if (telemetry && evidence === "pending") evidenceBanner = l(`Requested version ${requestedVersionText}; device reports applied version ${appliedVersionText}. The change is pending until the applied version matches.`, `요청 버전 ${requestedVersionText}; 기기 보고 적용 버전 ${appliedVersionText}. 적용 버전이 일치할 때까지 변경은 대기 상태입니다.`);
  else if (telemetry && evidence === "applied") evidenceBanner = l(`Applied version ${requestedVersionText} matches the requested version.`, `적용 버전 ${requestedVersionText}이 요청 버전과 일치합니다.`);
  else if (telemetry) evidenceBanner = l("No permission state reported.", "보고된 권한 상태가 없습니다.");

  if (error && error.kind === "unsupported") evidenceBanner = l("Permission controls are not supported by this server.", "이 서버에서는 권한 제어를 지원하지 않습니다.");
  else if (error) evidenceBanner = l("Permission state could not be loaded.", "권한 상태를 불러오지 못했습니다.");

  const noticeText = notice ? noticeCopy(notice, ko) : null;

  return (
    <section className={`rc-perm${open ? " is-open" : ""}`} aria-label={l("Device permissions", "기기 권한")}>
      <button
        type="button"
        className="rc-perm-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="rc-perm-toggle-main">
          <strong>{l("Permissions", "권한")}</strong>
          <span className={`rc-perm-badge rc-perm-${evidence}`}>{evidenceLabel}</span>
        </span>
        <span className="rc-perm-toggle-meta">
          {isDraft
            ? l("Initial draft · not reported or effective", "초기 초안 · 미보고, 미적용")
            : hasPermissionData && telemetry?.version !== null && telemetry?.version !== undefined
              ? `${l("Requested", "요청")} v${telemetry.version}${telemetry.appliedVersion !== null && telemetry.appliedVersion !== undefined ? ` · ${l("Applied", "적용")} v${telemetry.appliedVersion}` : ""}`
              : l("Not reported", "미보고")}
        </span>
        <IconChevron size={15} />
      </button>

      {open && (
        <div
          className="rc-perm-panel"
          id={panelId}
          onKeyDown={(event) => {
            if (event.key === "Escape" && pending) {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
        >
          {evidenceBanner && <p className="rc-perm-banner" role="status">{evidenceBanner}</p>}
          {!admin && <p className="rc-perm-note"><IconInfo size={14} /> {l("Only administrators can change permissions. Values are read-only for you.", "관리자만 권한을 변경할 수 있습니다. 현재 값은 읽기 전용입니다.")}</p>}
          {noticeText && (
            <p className={`rc-perm-notice${noticeText.risky ? " is-error" : " is-info"}`} role={noticeText.risky ? "alert" : "status"}>
              {noticeText.risky ? <IconWarn size={14} /> : <IconInfo size={14} />} {noticeText.text}
            </p>
          )}

          <ul className="rc-perm-rows">
            {PERMISSION_KEYS.map((key) => {
              const raw = isDraft ? INITIAL_POLICY_DRAFT[key] : permissions ? permissions[key] : undefined;
              const value = typeof raw === "boolean" ? raw : null;
              const supported = value !== null;
              const label = PERMISSION_LABELS[key][ko ? "ko" : "en"];
              const stateText = value === null ? l("Not reported", "미보고") : value ? l("On", "켜짐") : l("Off", "꺼짐");
              const rowDisabled = baseDisabled || !supported || pending !== null;
              const rowEvidence = isDraft
                ? ` · ${l("Initial draft, not reported or effective", "초기 초안, 미보고·미적용")}`
                : supported && !loading && error === null && evidence !== "unavailable" ? ` · ${permissionEvidenceLabel(evidence, ko)}` : "";
              const isPending = pending?.key === key;
              const switchLabel = l(`${label}: ${value === null ? "not reported" : value ? "on" : "off"}`, `${label}: ${value === null ? "미보고" : value ? "켜짐" : "꺼짐"}`);
              return (
                <li key={key} className={`rc-perm-row${isPending ? " is-pending" : ""}`}>
                  <div className="rc-perm-label">
                    <span className="rc-perm-name">{label}</span>
                    <span className="rc-perm-state">{stateText}{rowEvidence}</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className="rc-switch"
                    aria-checked={value === true}
                    aria-label={switchLabel}
                    disabled={rowDisabled}
                    onClick={() => { if (value !== null) onRequest(key, !value); }}
                  >
                    <span className="rc-switch-thumb" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>

          {pending && (
            <div className="rc-perm-confirm" role="group" aria-label={l("Confirm permission change", "권한 변경 확인")}>
              <p>
                {pending.next
                  ? l(`Allow “${pendingLabel}” on this device?`, `이 기기에서 “${pendingLabel}” 권한을 허용할까요?`)
                  : l(`Turn off “${pendingLabel}” on this device?`, `이 기기에서 “${pendingLabel}” 권한을 끌까요?`)}
              </p>
              {isDraft && (
                <div className="rc-perm-draft">
                  <p>{l("First policy save sends the full initial settings below with version 0. Values are an initial draft, not reported or effective yet.", "첫 정책 저장은 아래 전체 초기 설정을 버전 0으로 전송합니다. 값은 보고되거나 적용된 값이 아닌 초기 초안입니다.")}</p>
                  <ul>
                    {PERMISSION_KEYS.map((key) => (
                      <li key={key}>
                        {PERMISSION_LABELS[key][ko ? "ko" : "en"]}: {draftPreview[key] ? l("On", "켜짐") : l("Off", "꺼짐")}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="rc-perm-confirm-actions">
                <button ref={confirmRef} type="button" className="rc-perm-confirm-btn is-primary" onClick={onConfirm} disabled={saving}>
                  {saving ? l("Saving…", "저장 중…") : isDraft ? l("Confirm and save initial policy", "확인 및 초기 정책 저장") : l("Confirm", "확인")}
                </button>
                <button type="button" className="rc-perm-confirm-btn" onClick={onCancel} disabled={saving}>
                  {l("Cancel", "취소")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export type HistorySource = "record" | "reportControl" | "recentReports" | "telemetry";

export interface HistoryEntry {
  readonly key: string;
  readonly at: number | null;
  readonly rawTime: string | null;
  readonly source: HistorySource;
  readonly text: string;
  readonly action: "suspend" | "resume" | null;
  readonly actor: string | null;
  readonly sequence: number | null;
  readonly version: string | null;
  readonly os: string | null;
  readonly event?: string | null;
  readonly changedKeys?: readonly string[];
  readonly changedPermissions?: readonly PermissionKey[];
  readonly requestedVersion?: number | null;
  readonly appliedVersion?: number | null;
}

function entryFromIso(rawValue: unknown): { readonly at: number | null; readonly rawTime: string | null } {
  const raw = typeof rawValue === "string" ? rawValue : "";
  const parsed = Date.parse(raw);
  return { at: Number.isFinite(parsed) ? parsed : null, rawTime: raw || null };
}

export function collectHistory(record: DeviceRecord, telemetry: Telemetry | null): HistoryEntry[] {
  const entries: HistoryEntry[] = [];

  if (record.history.kind === "observed") {
    const items = Array.isArray(record.history.value) ? record.history.value : [];
    items.forEach((item, index) => {
      const { at, rawTime } = entryFromIso(item.receivedAt);
      entries.push({
        key: `record:${index}:${rawTime ?? ""}`,
        at,
        rawTime,
        source: "record",
        text: redactSecrets(typeof item.summary === "string" ? item.summary : ""),
        action: null,
        actor: null,
        sequence: null,
        version: null,
        os: null,
      });
    });
  }

  if (record.reportControl && Array.isArray(record.reportControl.events)) {
    record.reportControl.events.forEach((event, index) => {
      const { at, rawTime } = entryFromIso(event.recordedAt);
      const action = event.action === "suspend" || event.action === "resume" ? event.action : null;
      entries.push({
        key: `control:${index}:${rawTime ?? ""}`,
        at,
        rawTime,
        source: "reportControl",
        text: "",
        action,
        actor: redactSecrets(typeof event.actor === "string" ? event.actor : ""),
        sequence: null,
        version: null,
        os: null,
      });
    });
  }

  if (Array.isArray(record.recentReports)) {
    record.recentReports.forEach((report, index) => {
      const { at, rawTime } = entryFromIso(report.receivedAt);
      entries.push({
        key: `recent:${index}:${rawTime ?? ""}:${String(report.sequence)}`,
        at,
        rawTime,
        source: "recentReports",
        text: "",
        action: null,
        actor: null,
        sequence: Number.isFinite(report.sequence) ? report.sequence : null,
        version: typeof report.version === "string" ? redactSecrets(report.version) : null,
        os: typeof report.os === "string" ? report.os : null,
      });
    });
  }

  if (telemetry) {
    telemetry.history.forEach((item, index) => {
      const event = redactSecrets(item.event);
      const changedKeys = (item.changedKeys ?? []).map((key) => redactSecrets(key));
      const changedPermissions = (item.changedPermissions ?? []).filter((key) => PERMISSION_KEY_SET.has(key));
      const changed = changedKeys.length > 0
        ? ` [${changedKeys.join(", ")}]`
        : "";
      entries.push({
        key: `telemetry:${index}:${item.at}`,
        at: item.at,
        rawTime: null,
        source: "telemetry",
        text: `${event}${changed}`,
        action: null,
        actor: null,
        sequence: null,
        version: item.version === null || item.version === undefined ? null : String(item.version),
        os: null,
        event,
        changedKeys,
        changedPermissions,
        requestedVersion: item.requestedVersion ?? null,
        appliedVersion: item.appliedVersion ?? null,
      });
    });
  }

  return entries.sort((a, b) => {
    const aTime = a.at ?? -Infinity;
    const bTime = b.at ?? -Infinity;
    if (aTime !== bTime) return bTime - aTime;
    if (a.source === "recentReports" && b.source === "recentReports") return (b.sequence ?? -Infinity) - (a.sequence ?? -Infinity);
    return 0;
  });
}

function historyOsLabel(value: string, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const raw = value.trim().toLowerCase();
  if (raw === "windows" || raw === "win" || raw === "win32" || raw.startsWith("windows ")) return "Windows";
  if (raw === "macos" || raw === "mac" || raw === "darwin" || raw === "osx" || raw === "mac os" || raw.startsWith("macos ")) return "macOS";
  if (raw === "linux" || raw.startsWith("linux ")) return "Linux";
  return value.trim() ? redactSecrets(value.trim()) : l("Unknown OS", "알 수 없는 OS");
}

const HISTORY_SOURCES: readonly HistorySource[] = ["record", "reportControl", "recentReports", "telemetry"];

interface HistoryFilterOption {
  readonly value: string;
  readonly label: string;
  readonly matches: (entry: HistoryEntry) => boolean;
}

export interface HistorySelection {
  readonly scopeKey: string;
  readonly deviceId: string | null;
  readonly generation: number | null;
  readonly value: string;
}

function historySourceLabel(source: HistorySource, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  switch (source) {
    case "record": return l("Change history", "변경 이력");
    case "reportControl": return l("Reporting control", "보고 제어");
    case "recentReports": return l("Accepted report", "수신된 보고");
    case "telemetry": return l("Host telemetry", "호스트 진단");
  }
}

function historyEventLabel(event: string, ko: boolean): string | null {
  switch (event) {
    case "permissions-requested":
      return ko ? "권한 요청됨" : "Permissions requested";
    case "version-applied":
      return ko ? "버전 적용됨" : "Version applied";
    default:
      return null;
  }
}

function historyPermissionList(keys: readonly PermissionKey[], ko: boolean): string {
  return keys.map((key) => {
    const label = PERMISSION_LABELS[key];
    return `${ko ? label.ko : label.en} (${key})`;
  }).join(", ");
}

function historyTimeLabel(entry: HistoryEntry, ko: boolean): string {
  const l = (en: string, kor: string) => (ko ? kor : en);
  if (entry.at !== null) {
    const date = new Date(entry.at);
    if (!Number.isNaN(date.getTime())) {
      return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      }).format(date);
    }
  }
  return entry.rawTime ?? l("Time not reported", "시각 미보고");
}

function HistoryItem({ entry, ko }: { readonly entry: HistoryEntry; readonly ko: boolean }) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  let title = "";
  let extra: string | null = null;
  switch (entry.source) {
    case "record":
      title = entry.text || l("(No summary)", "(요약 없음)");
      break;
    case "reportControl":
      title = entry.action === "suspend" ? l("Reports suspended", "보고 일시정지")
        : entry.action === "resume" ? l("Reports resumed", "보고 재개")
          : l("Reporting control changed", "보고 제어 변경");
      extra = entry.actor ? l(`Actor: ${entry.actor}`, `작업자: ${entry.actor}`) : null;
      break;
    case "recentReports": {
      title = entry.sequence !== null ? l(`Accepted report #${entry.sequence}`, `수신된 보고 #${entry.sequence}`) : l("Accepted report", "수신된 보고");
      const parts: string[] = [];
      if (entry.version) parts.push(l(`Version ${entry.version}`, `버전 ${entry.version}`));
      if (entry.os) parts.push(historyOsLabel(entry.os, ko));
      extra = parts.length > 0 ? parts.join(" · ") : null;
      break;
    }
    case "telemetry": {
      const rawEvent = entry.event ?? null;
      const localizedEvent = rawEvent !== null ? historyEventLabel(rawEvent, ko) : null;
      const fallbackText = redactSecrets(entry.text || rawEvent || "");
      title = localizedEvent ?? (fallbackText || l("(No event text)", "(이벤트 내용 없음)"));
      const legacyChanged = entry.changedKeys ?? [];
      const changedPermissions = entry.changedPermissions ?? [];
      const legacyInTitle = rawEvent !== null && localizedEvent === null && legacyChanged.length > 0;
      const details: string[] = [];
      const requestedVersion = entry.requestedVersion ?? null;
      const appliedVersion = entry.appliedVersion ?? null;
      if (requestedVersion !== null) {
        details.push(l(`Requested version v${requestedVersion}`, `요청 버전 v${requestedVersion}`));
      }
      if (appliedVersion !== null) {
        details.push(l(`Applied version v${appliedVersion}`, `적용 버전 v${appliedVersion}`));
      }
      if (requestedVersion === null && appliedVersion === null && entry.version) {
        const version = redactSecrets(entry.version);
        details.push(l(`Version ${version}`, `버전 ${version}`));
      }
      if (changedPermissions.length > 0) {
        details.push(l(
          `Changed permissions: ${historyPermissionList(changedPermissions, false)}`,
          `변경된 권한: ${historyPermissionList(changedPermissions, true)}`,
        ));
      } else if (legacyChanged.length > 0 && !legacyInTitle) {
        details.push(`[${legacyChanged.map((key) => redactSecrets(key)).join(", ")}]`);
      }
      extra = details.length > 0 ? details.join(" · ") : null;
      break;
    }
  }
  const dateTime = isoTime(entry.at);
  return (
    <li className={`rc-hist-item rc-hist-item-${entry.source}`}>
      <div className="rc-hist-meta">
        <span className={`rc-hist-source rc-hist-source-${entry.source}`}>{historySourceLabel(entry.source, ko)}</span>
        <time dateTime={dateTime}>{historyTimeLabel(entry, ko)}</time>
      </div>
      <p className="rc-hist-text">{title}</p>
      {extra && <p className="rc-hist-extra">{extra}</p>}
    </li>
  );
}

export function HistoryList({ record, telemetry, telemetryLoading, telemetryError, ko, scopeKey = "", selection, onSelectionChange }: {
  readonly record: DeviceRecord;
  readonly telemetry: Telemetry | null;
  readonly telemetryLoading: boolean;
  readonly telemetryError: DiagnosticsError | null;
  readonly ko: boolean;
  readonly scopeKey?: string;
  readonly selection?: HistorySelection | null;
  readonly onSelectionChange?: (next: HistorySelection) => void;
}) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const filterId = useId();
  const entries = collectHistory(record, telemetry);
  const recordMissing = record.history.kind === "missing";
  const [localSelection, setLocalSelection] = useState<HistorySelection | null>(null);
  const controlled = selection !== undefined;
  const activeSelection: HistorySelection | null = controlled ? selection ?? null : localSelection;

  const presentSources = new Set<HistorySource>();
  const presentEvents = new Set<string>();
  for (const entry of entries) {
    presentSources.add(entry.source);
    if (entry.source === "telemetry" && typeof entry.event === "string" && entry.event.trim().length > 0) {
      presentEvents.add(entry.event);
    }
  }
  const allOption: HistoryFilterOption = { value: "all", label: l("All", "전체"), matches: () => true };
  const options: readonly HistoryFilterOption[] = [
    allOption,
    ...HISTORY_SOURCES.filter((source) => presentSources.has(source)).map((source): HistoryFilterOption => ({
      value: `source:${source}`,
      label: historySourceLabel(source, ko),
      matches: (entry) => entry.source === source,
    })),
    ...[...presentEvents].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((event): HistoryFilterOption => ({
      value: `event:${event}`,
      label: historyEventLabel(event, ko) ?? redactSecrets(event.trim()),
      matches: (entry) => entry.source === "telemetry" && entry.event === event,
    })),
  ];
  const scopedSelection: HistorySelection = activeSelection !== null && activeSelection.scopeKey === scopeKey
    ? activeSelection
    : { scopeKey, deviceId: null, generation: null, value: allOption.value };
  const boundaryChanged = telemetry !== null
    && scopedSelection.deviceId !== null
    && (scopedSelection.deviceId !== telemetry.id || scopedSelection.generation !== telemetry.generation);
  const nextDeviceId = telemetry !== null ? telemetry.id : scopedSelection.deviceId;
  const nextGeneration = telemetry !== null ? telemetry.generation : scopedSelection.generation;
  const candidateValue = boundaryChanged ? allOption.value : scopedSelection.value;
  const candidatePresent = options.some((option) => option.value === candidateValue);
  const waitingForTelemetry = telemetryLoading || telemetryError !== null;
  const candidateEvent = candidateValue.startsWith("event:") ? candidateValue.slice("event:".length) : null;
  const candidateIsTelemetryFilter = candidateEvent !== null || candidateValue === "source:telemetry";
  const keepPending = candidateValue !== allOption.value
    && !candidatePresent
    && waitingForTelemetry
    && candidateIsTelemetryFilter;
  const nextStoredValue = candidatePresent || keepPending ? candidateValue : allOption.value;
  const pendingOption: HistoryFilterOption | null = keepPending
    ? {
        value: candidateValue,
        label: candidateEvent !== null
          ? historyEventLabel(candidateEvent, ko) ?? redactSecrets(candidateEvent.trim())
          : historySourceLabel("telemetry", ko),
        matches: candidateEvent !== null
          ? (entry: HistoryEntry) => entry.source === "telemetry" && entry.event === candidateEvent
          : (entry: HistoryEntry) => entry.source === "telemetry",
      }
    : null;
  const visibleOptions = pendingOption ? [...options, pendingOption] : options;
  const selectedValue = visibleOptions.some((option) => option.value === nextStoredValue)
    ? nextStoredValue
    : allOption.value;
  useEffect(() => {
    const unchanged = activeSelection !== null
      && activeSelection.scopeKey === scopeKey
      && activeSelection.deviceId === nextDeviceId
      && activeSelection.generation === nextGeneration
      && activeSelection.value === nextStoredValue;
    if (unchanged) return;
    const next: HistorySelection = { scopeKey, deviceId: nextDeviceId, generation: nextGeneration, value: nextStoredValue };
    if (!controlled) setLocalSelection(next);
    onSelectionChange?.(next);
  }, [activeSelection, controlled, onSelectionChange, scopeKey, nextDeviceId, nextGeneration, nextStoredValue]);
  const activeOption = visibleOptions.find((option) => option.value === selectedValue) ?? allOption;
  const visibleEntries = entries.filter(activeOption.matches);

  let emptyText: string | null = null;
  if (entries.length === 0) {
    if (recordMissing && telemetryLoading) emptyText = l("Device change history is unavailable. Host telemetry history is still loading.", "기기 변경 이력을 확인할 수 없습니다. 호스트 진단 이력을 불러오는 중입니다.");
    else if (recordMissing && telemetry !== null) emptyText = l("Device change history is unavailable. No host telemetry history events were recorded.", "기기 변경 이력을 확인할 수 없습니다. 기록된 호스트 진단 이력 이벤트가 없습니다.");
    else if (recordMissing) emptyText = l("Device change history is unavailable. Host telemetry history is not available.", "기기 변경 이력을 확인할 수 없습니다. 호스트 진단 이력을 확인할 수 없습니다.");
    else if (telemetryLoading) emptyText = l("No device change history recorded. Host telemetry history is still loading.", "기록된 기기 변경 이력이 없습니다. 호스트 진단 이력을 불러오는 중입니다.");
    else if (telemetry !== null) emptyText = l("No change history recorded.", "기록된 변경 이력이 없습니다.");
    else emptyText = l("No device change history recorded. Host telemetry history is not available.", "기록된 기기 변경 이력이 없습니다. 호스트 진단 이력을 확인할 수 없습니다.");
  }

  return (
    <section className="rc-section rc-hist-section" aria-label={l("Change history", "변경 이력")}>
      <h3>{l("Change history", "변경 이력")}</h3>
      {entries.length > 0 && (
        <div className="rc-hist-filter">
          <label className="rc-hist-filter-label" htmlFor={filterId}>
            {l("Filter history", "이력 필터")}
          </label>
          <select
            id={filterId}
            className="rc-hist-filter-select"
            value={selectedValue}
            onChange={(event) => {
              const next = event.target.value;
              const nextSelection: HistorySelection = {
                scopeKey,
                deviceId: nextDeviceId,
                generation: nextGeneration,
                value: visibleOptions.some((option) => option.value === next) ? next : allOption.value,
              };
              if (!controlled) setLocalSelection(nextSelection);
              onSelectionChange?.(nextSelection);
            }}
          >
            {visibleOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>
      )}
      {recordMissing && entries.length > 0 && (
        <p className="rc-muted rc-hist-note">{l("Device change history is unavailable; showing other available event records.", "기기 변경 이력을 확인할 수 없습니다. 다른 사용 가능한 이벤트 기록을 표시합니다.")}</p>
      )}
      {emptyText && <p className="rc-muted">{emptyText}</p>}
      {entries.length > 0 && visibleEntries.length === 0 && (
        <p className="rc-muted rc-hist-empty" role="status">
          {l("No history entries match the selected filter.", "선택한 필터와 일치하는 이력 항목이 없습니다.")}
        </p>
      )}
      {visibleEntries.length > 0 && (
        <ol className="rc-history rc-hist-list">
          {visibleEntries.map((entry) => <HistoryItem key={entry.key} entry={entry} ko={ko} />)}
        </ol>
      )}
      {telemetryLoading && (
        <div className="rc-hist-status" role="status">
          <IconRefresh size={13} /> {l("Loading host telemetry history…", "호스트 진단 이력 불러오는 중…")}
        </div>
      )}
      {!telemetryLoading && telemetryError && (
        <div className="rc-hist-status" role="note">
          <IconInfo size={13} /> {telemetryError.kind === "unsupported"
            ? l("Host telemetry history is not available from this server.", "이 서버에서는 호스트 진단 이력을 제공하지 않습니다.")
            : l("Host telemetry history could not be loaded.", "호스트 진단 이력을 불러오지 못했습니다.")}
        </div>
      )}
    </section>
  );
}
