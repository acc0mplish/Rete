import type { DeviceRecord, PlatformPreflight } from "./contracts.ts";
import { linuxCaptureLabel, validLinuxCapturePath } from "./linuxCapturePath.ts";

export interface CheckSnapshot {
  readonly id: string;
  readonly siteId: string;
  readonly generation: number;
  readonly revision: string;
  readonly sequence: number;
  readonly os: DeviceRecord["os"];
  readonly version: string;
  readonly preflight: PlatformPreflight;
}

const commonFields = {
  arch: { x64: "x64", arm64: "arm64", other: "기타" },
  space: { enough: "충족", insufficient: "부족", unknown: "미확인" },
};

const macPermissions = {
  granted: "허용됨", denied: "허용 안 됨", "restart-required": "재실행 필요", unknown: "미확인",
};
const linuxCapabilities = {
  available: "사용 가능으로 보고됨", blocked: "차단됨", "approval-required": "포털 승인 대기", unknown: "미확인",
};
const platformFields = {
  windows: {
    install: { system: "시스템 설치", user: "사용자 설치", unknown: "미확인" },
    service: {
      running: "실행 중", stopped: "중지됨", missing: "서비스 없음", "not-applicable": "해당 없음", unknown: "미확인",
    },
    tray: { running: "실행 중", stopped: "중지됨", unknown: "미확인" },
    session: { active: "로그인 중", "signed-out": "로그인한 사용자 없음", unknown: "미확인" },
  },
  macos: { screen: macPermissions, input: macPermissions },
  linux: {
    session: { x11: "X11", wayland: "Wayland", headless: "그래픽 세션 없음", unknown: "미확인" },
    capture: linuxCapabilities,
    input: linuxCapabilities,
  },
};

function isCanonicalReceipt(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) && instant.toISOString() === value;
}

export function copyPreflight(os: DeviceRecord["os"], input: unknown): PlatformPreflight | null {
  if (os === "unknown" || !Object.hasOwn(platformFields, os) || !input || typeof input !== "object" ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return null;

  const value = input as PlatformPreflight;
  const hasCapturePath = Object.hasOwn(value, "capturePath");
  const fields = Object.entries({ ...commonFields, ...platformFields[os] });
  if ((hasCapturePath && os !== "linux") || Reflect.ownKeys(value).length !== fields.length + 2 + Number(hasCapturePath) ||
      !Object.hasOwn(value, "receivedAt") || !isCanonicalReceipt(value.receivedAt) ||
      !Object.hasOwn(value, "requiredMiB") || !Number.isSafeInteger(value.requiredMiB) ||
      value.requiredMiB < 1 || value.requiredMiB > 1048576) return null;

  const evidence = value as unknown as Record<string, unknown>;
  for (const [field, labels] of fields) {
    const status = evidence[field];
    if (!Object.hasOwn(value, field) || typeof status !== "string" || !Object.hasOwn(labels, status)) return null;
  }

  // Match the registry's platform combinations as well as its allowed values.
  const common = {
    receivedAt: value.receivedAt, requiredMiB: value.requiredMiB, arch: value.arch, space: value.space,
  };
  if (os === "windows" && "install" in value) {
    const { install, service, tray, session } = value;
    if ((install === "user" && service !== "not-applicable") ||
        (install === "system" && service === "not-applicable") ||
        (install === "unknown" && service !== "unknown")) return null;
    return { ...common, install, service, tray, session };
  }
  if (os === "macos" && "screen" in value) {
    return { ...common, screen: value.screen, input: value.input };
  }
  if (os === "linux" && "capture" in value) {
    const { session, capture, input } = value;
    const capabilities = [capture, input];
    if ((session !== "wayland" && capabilities.includes("approval-required")) ||
        (session === "headless" && capabilities.includes("available"))) return null;
    const preflight = { ...common, session, capture, input };
    if (!hasCapturePath) return preflight;
    const { capturePath } = value;
    return validLinuxCapturePath(capturePath, value) ? { ...preflight, capturePath } : null;
  }
  return null;
}

export function checkSnapshot(device: DeviceRecord): CheckSnapshot | null {
  const control = device.reportControl;
  const latest = device.recentReports?.[0];
  if (device.reportState !== "normal" || device.collectionOutage !== null || device.reportSuspended ||
      !control || control.id !== device.id || control.suspended !== false ||
      !Number.isSafeInteger(control.generation) || control.generation < 1 ||
      typeof control.revision !== "string" || control.revision.length !== 64 || !/^[0-9a-f]+$/.test(control.revision) ||
      (device.enrollment !== undefined && device.enrollment?.generation !== control.generation) ||
      !latest || !Number.isSafeInteger(latest.sequence) || latest.sequence < 1 ||
      typeof device.version !== "string" || latest.version !== device.version ||
      latest.os !== device.os || latest.receivedAt !== device.lastReportAt) return null;

  const preflight = copyPreflight(device.os, device.preflight);
  if (!preflight || preflight.receivedAt !== latest.receivedAt) return null;

  return {
    id: device.id,
    siteId: device.site.id,
    generation: control.generation,
    revision: control.revision,
    sequence: latest.sequence,
    os: device.os,
    version: device.version,
    preflight,
  };
}

interface CheckChange {
  field: string;
  before: string;
  after: string;
}

type CheckInvalidation = "missing" | "binding" | "platform" | "sequence" | "clock" | "conflict";

interface CheckComparison {
  kind: "invalid" | "waiting" | "same" | "changed";
  changes: readonly CheckChange[];
}

function evaluateChecks(base: CheckSnapshot, current: CheckSnapshot | null):
  | { kind: "invalid"; reason: CheckInvalidation }
  | { kind: "waiting" | "same" | "changed"; changes: readonly CheckChange[] } {
  if (!current) return { kind: "invalid", reason: "missing" };
  if (base.id !== current.id || base.siteId !== current.siteId ||
      base.generation !== current.generation || base.revision !== current.revision) {
    return { kind: "invalid", reason: "binding" };
  }
  if (base.os !== current.os || base.os === "unknown") return { kind: "invalid", reason: "platform" };
  if (current.sequence < base.sequence) return { kind: "invalid", reason: "sequence" };
  if (current.preflight.receivedAt < base.preflight.receivedAt) return { kind: "invalid", reason: "clock" };

  const before: Record<string, unknown> = { ...base.preflight };
  const after: Record<string, unknown> = { ...current.preflight };
  const fields: Record<string, Readonly<Record<string, string>> | null> = {
    arch: commonFields.arch,
    requiredMiB: null,
    space: commonFields.space,
    ...platformFields[base.os],
  };
  const changes: CheckChange[] = [];
  for (const [field, labels] of Object.entries(fields)) {
    if (before[field] === after[field]) continue;
    changes.push({
      field,
      before: labels ? labels[String(before[field])] : `${before[field]} MiB`,
      after: labels ? labels[String(after[field])] : `${after[field]} MiB`,
    });
  }
  if (base.os === "linux" && "capture" in base.preflight && "capture" in current.preflight) {
    const beforePath = base.preflight.capturePath;
    const afterPath = current.preflight.capturePath;
    if (beforePath !== afterPath) {
      changes.push({ field: "capturePath", before: linuxCaptureLabel(beforePath), after: linuxCaptureLabel(afterPath) });
    }
  }
  if (current.sequence === base.sequence) {
    const identical = changes.length === 0 && base.version === current.version &&
      base.preflight.receivedAt === current.preflight.receivedAt;
    return identical ? { kind: "waiting", changes: [] } : { kind: "invalid", reason: "conflict" };
  }
  return { kind: changes.length ? "changed" : "same", changes };
}

export function checkInvalidation(base: CheckSnapshot, current: CheckSnapshot | null): CheckInvalidation | null {
  const result = evaluateChecks(base, current);
  return result.kind === "invalid" ? result.reason : null;
}

export function compareChecks(base: CheckSnapshot, current: CheckSnapshot | null): CheckComparison {
  const result = evaluateChecks(base, current);
  return result.kind === "invalid" ? { kind: "invalid", changes: [] } : result;
}
