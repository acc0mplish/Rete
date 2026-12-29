import { OS_LABELS, REPORT_STATE_LABELS } from "../src/components/management/contracts.ts";
import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { copyPreflight } from "../src/components/management/preflightCompare.ts";
import { validTimestamp } from "./groupHealth.ts";
import { validPolicyEvidence } from "./policyEvidence.ts";

export { createSyntheticSupportDispatch, type SyntheticSupportCheck } from "./supportCheckpoint.ts";

export function supportBinding(device: DeviceRecord) {
  const { enrollment, reportControl } = device;
  if (reportControl && (reportControl.id !== device.id ||
      (enrollment && enrollment.generation !== reportControl.generation))) return null;
  const generation = enrollment?.generation ?? reportControl?.generation;
  if (!device.id || !device.site.id || generation === undefined || !Number.isSafeInteger(generation) ||
      generation < 1) return null;
  return JSON.stringify([device.id, device.site.id, generation]);
}

function supportFacts(device: DeviceRecord) {
  const preflight = copyPreflight(device.os, device.preflight);
  const current = preflight?.receivedAt === device.lastReportAt ? preflight : null;
  const windows = current && "install" in current ? current : null;
  const linux = current && "capture" in current ? current : null;
  const mac = current && "screen" in current ? current : null;
  const hosts = device.capabilities.filter(item => item.id === "core.host");
  const host = hosts.length === 1 ? hosts[0] : undefined;
  const hostStatus = host?.available.kind === "observed" && host.available.observedAt === device.lastReportAt &&
    host.available.value === (host.reportedStatus === "available")
    ? host.reportedStatus : undefined;
  return { windows, linux, mac, hostStatus };
}

function reportFreshness(device: DeviceRecord, now: number) {
  if (!Number.isFinite(now) || !validTimestamp(device.lastReportAt) || Date.parse(device.lastReportAt) > now ||
      device.reportSuspended || device.reportControl?.suspended || device.collectionOutage) return "미확인";
  if (device.reportState === "normal") return "조회 시 정상";
  if (device.reportState === "delayed" || device.reportState === "long-unreported") return "이전 보고";
  return "미확인";
}

const labels: Record<string, string> = {
  system: "시스템 설치", user: "사용자별 설치", running: "실행 중", stopped: "중지됨",
  missing: "서비스 없음", "not-applicable": "해당 없음", active: "로그인 중",
  "signed-out": "로그인한 사용자 없음", x11: "X11", wayland: "Wayland",
  headless: "그래픽 세션 없음", granted: "허용됨", denied: "거부됨",
  "restart-required": "재실행 필요", available: "사용 가능으로 보고됨", blocked: "차단됨",
  "approval-required": "포털 승인 대기", "not-included": "기능 미포함",
  "policy-blocked": "정책 차단으로 보고됨", "permission-required": "권한 필요",
};

const signal = (value: string | undefined) => value && Object.hasOwn(labels, value) ? labels[value] : "미확인";

function describe(device: DeviceRecord, freshness: string, visiblePolicy: DeviceRecord["policyEvidence"]) {
  // Compare facts attached to the supplied receipt even when the browser clock cannot confirm freshness.
  const hasReportFacts = validTimestamp(device.lastReportAt) && device.reportState === "normal" &&
    !device.reportSuspended && !device.reportControl?.suspended && !device.collectionOutage;
  const { windows, linux, mac, hostStatus } = hasReportFacts
    ? supportFacts(device) : { windows: null, linux: null, mac: null, hostStatus: undefined };
  const policy = freshness === "조회 시 정상" ? device.policyEvidence : undefined;
  const policyLabel = (entry: NonNullable<typeof policy>["terminal"] | undefined) =>
    entry && entry.receivedAt === device.lastReportAt
      ? `v${entry.version} · 기기 ${entry.local === "allow" ? "허용" : "차단"} · 적용 ${{
        allow: "허용", deny: "차단", approval_required: "승인 필요",
      }[entry.effective]}`
      : "미확인";
  return {
    "보고 상태": device.reportSuspended || device.reportControl?.suspended ? "보고 정지"
      : device.collectionOutage ? "수집 장애" : REPORT_STATE_LABELS[device.reportState],
    "운영체제": OS_LABELS[device.os],
    "보고 신선도": freshness,
    "설치 범위": signal(windows?.install),
    "Windows 서비스": signal(windows?.service),
    "Windows 트레이": signal(windows?.tray),
    "사용자 로그인 또는 그래픽 세션": signal(windows?.session ?? linux?.session),
    "화면 캡처": signal(mac?.screen ?? linux?.capture),
    "입력 제어": signal(mac?.input ?? linux?.input),
    "호스트 기능": signal(hostStatus),
    "터미널 정책 보고": policyLabel(visiblePolicy?.terminal ? policy?.terminal : undefined),
    "클립보드 정책 보고": policyLabel(visiblePolicy?.["clipboard.text-image"] ? policy?.["clipboard.text-image"] : undefined),
    "현재 화면 잠금": "미확인",
    "원격 접속 정책": "미확인",
    "현장 승인": "미확인",
  };
}

function recovery(device: DeviceRecord, freshness: string): string[] {
  if (device.reportSuspended || device.reportControl?.suspended) {
    return ["조직 관리자에게 보고 정지 상태를 확인하고, 보고 재개 후 다시 조회하세요."];
  }
  if (device.collectionOutage) return ["조직 관리자에게 수집 장애를 확인하고, 복구 후 다시 조회하세요."];
  if (freshness !== "조회 시 정상") {
    return ["기기의 전원, 네트워크와 Rete 실행 상태를 확인하고 새 보고가 수신되면 다시 조회하세요."];
  }
  const { windows, linux, mac, hostStatus } = supportFacts(device);
  const steps: string[] = [];
  if (!windows && !linux && !mac) steps.push("현재 보고에 연결된 플랫폼 점검을 현장 기기에서 확인하세요.");
  if (windows?.install === "user") steps.push("사용자별 설치입니다. 로그인 세션에서 Rete 실행 상태를 확인하세요.");
  if (windows?.tray === "stopped") steps.push("현장 기기의 Rete 트레이가 실행 중인지 확인하세요.");
  if (windows?.install === "unknown") steps.push("현장 기기의 Windows 설치 범위를 확인하세요.");
  if (windows?.session === "signed-out" || windows?.session === "unknown" ||
      linux?.session === "headless" || linux?.session === "unknown") {
    steps.push("현장 기기에 로그인한 사용자 또는 그래픽 세션이 있는지 확인하세요.");
  }
  if (windows?.install === "system" && windows.service !== "running") {
    steps.push("현장 기기에서 Windows 서비스 실행 상태를 확인하세요.");
  }
  if (mac && (mac.screen !== "granted" || mac.input !== "granted")) {
    steps.push("macOS의 화면 기록과 입력 제어 권한을 확인하세요. 재실행 필요로 보고된 경우 Rete를 다시 실행한 뒤 보고를 확인하세요.");
  }
  if (linux && (linux.capture !== "available" || linux.input !== "available")) {
    steps.push(linux.capture === "approval-required" || linux.input === "approval-required"
      ? "현장 그래픽 세션에서 포털 승인 요청을 확인하세요."
      : "현장 그래픽 세션에서 화면 캡처와 입력 제어 권한을 확인하세요.");
  }
  if (hostStatus === "policy-blocked") steps.push("조직 관리자에게 호스트 기능 정책을 확인하세요.");
  if (hostStatus === "permission-required") steps.push("현장 기기에서 호스트 기능에 필요한 권한을 확인하세요.");
  steps.push("현장 담당자에게 잠금과 승인 상태를 확인하고 조직 관리자에게 접속 정책을 확인하세요.");
  return steps;
}

function reportMatches(device: DeviceRecord) {
  const latest = device.recentReports?.[0];
  return !latest ? !device.recentReports || device.lastReportAt === null :
    Number.isSafeInteger(latest.sequence) && latest.sequence > 0 &&
    latest.receivedAt === device.lastReportAt && latest.os === device.os && latest.version === device.version &&
    !device.recentReports?.slice(1).some(report => report.receivedAt === latest.receivedAt);
}

function policySnapshot(device: DeviceRecord) {
  const policy = device.policyEvidence;
  if (!policy || !validPolicyEvidence(device, true)) return null;
  return [policy.terminal, policy["clipboard.text-image"]].map(entry =>
    entry && [entry.version, entry.local, entry.effective]);
}

export function compareSupportRecheck(before: DeviceRecord, current: DeviceRecord, now = Date.now()) {
  const binding = supportBinding(before);
  if (binding === null || binding !== supportBinding(current)) return { kind: "binding-changed" } as const;
  const previous = before.recentReports?.[0];
  const latest = current.recentReports?.[0];
  const receipt = current.lastReportAt;
  if ((before.lastReportAt && (!receipt || receipt < before.lastReportAt)) ||
      (previous && (!latest || latest.sequence < previous.sequence))) return { kind: "report-regressed" } as const;
  const sameReceipt = receipt !== null && receipt === before.lastReportAt;
  const previousPolicy = policySnapshot(before);
  const currentPolicy = policySnapshot(current);
  if (!reportMatches(before) || !reportMatches(current) ||
      (before.lastReportAt !== null && !validTimestamp(before.lastReportAt)) ||
      (receipt !== null && !validTimestamp(receipt)) ||
      (previous && latest && previous.sequence === latest.sequence && !sameReceipt) ||
      (sameReceipt && (before.os !== current.os || before.version !== current.version ||
        (before.reportControl && current.reportControl &&
          before.reportControl.revision !== current.reportControl.revision) ||
        (previous && latest && previous.sequence !== latest.sequence) ||
        JSON.stringify(supportFacts(before)) !== JSON.stringify(supportFacts(current)) ||
        (previousPolicy && currentPolicy && JSON.stringify(previousPolicy) !== JSON.stringify(currentPolicy))))) {
    return { kind: "report-conflict" } as const;
  }
  const freshness = reportFreshness(current, now);
  const visiblePolicy = currentPolicy && freshness === "조회 시 정상" ? current.policyEvidence : undefined;
  const after = describe(current, freshness, visiblePolicy);
  const prior = describe(before, reportFreshness(before, now), previousPolicy ? visiblePolicy : undefined);
  const fields = (Object.keys(after) as (keyof typeof after)[])
    .map(label => ({ label, before: prior[label], after: after[label] }));
  return { kind: "checked", fields, steps: recovery(current, freshness), receivedAt: receipt } as const;
}
