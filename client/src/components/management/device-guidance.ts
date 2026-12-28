import type {
  CollectionOutage, DeviceRecord, DeviceRow, FeatureId, FeatureStatus, PolicyAction, PolicyModule,
} from "./contracts.ts";
import { isPolicyComparison } from "./contracts.ts";
import { controllerHost } from "./featureContext.ts";
import { POLICY_REPORT_LABELS } from "./filterLabels.ts";

type Guidance = {
  area: "report" | "version" | "features" | "policy";
  label: string;
  detail: string;
};

const featureNames: Record<FeatureId, string> = {
  terminal: "터미널",
  "clipboard.text-image": "텍스트·이미지 클립보드",
  "core.host": "호스트",
};

const featureOrder: readonly FeatureId[] = ["terminal", "clipboard.text-image", "core.host"];
const featureChecks = {
  "policy-blocked": ["기능 정책 확인", "정책 차단으로 보고됐습니다."],
  "permission-required": ["현장 권한 확인", "현장 권한이 필요하다고 보고됐습니다."],
  "not-included": ["빌드 구성 확인", "설치본에 포함되지 않았다고 보고됐습니다."],
  "not-applicable": ["기능 적용 조건 확인", "이 기기에는 해당 없음으로 보고됐습니다."],
  unknown: ["기능 상태 확인", "기능 상태 미확인입니다."],
  unreported: ["기능 보고 확인", "기능 상태가 보고되지 않았습니다."],
} as const;

type FeatureCheck = keyof typeof featureChecks;
const featurePriority: readonly FeatureCheck[] = [
  "policy-blocked", "permission-required", "not-included", "not-applicable", "unknown", "unreported",
];

type PolicyValue = PolicyAction | "unknown";
type PolicyChange = "lower" | "changed" | "incomparable";
const policyChangeChecks: Record<PolicyChange, readonly [string, string]> = {
  lower: ["정책 이력 확인", "상세 정책 보고 이력에서 최신과 직전 버전을 확인하세요."],
  changed: ["정책 이력 확인", "상세 정책 보고 이력에서 최신과 직전 유효값을 확인하세요."],
  incomparable: ["수신 기록 확인", "상세에서 보고 수신 상태와 정책 보고 이력을 확인하세요."],
};
const policyChecks: Record<PolicyValue, readonly [string, string]> = {
  deny: ["정책 거부 보고 확인", "유효 설정이 거부로 보고됐습니다."],
  approval_required: ["정책 승인 조건 확인", "유효 설정이 승인 필요로 보고됐습니다."],
  unknown: ["정책 보고 확인", "유효 설정 미확인입니다."],
  allow: ["정책 허용 보고 확인", "유효 설정이 허용으로 보고됐습니다."],
};
const policyPriority: readonly PolicyValue[] = ["deny", "approval_required", "unknown", "allow"];
const policyOrder: readonly PolicyModule[] = ["terminal", "clipboard.text-image"];

const reportChecks: Record<Exclude<DeviceRow["reportState"], "normal">, Guidance> = {
  pending: { area: "report", label: "수집 상태 확인", detail: "현재 보고 상태 판정이 보류됐습니다." },
  "never-reported": { area: "report", label: "첫 보고 확인", detail: "현재 등록에서 수신한 첫 보고가 없습니다." },
  "long-unreported": { area: "report", label: "장기 미보고 확인", detail: "마지막 보고 이후 장시간 새 보고가 없습니다." },
  delayed: { area: "report", label: "보고 지연 확인", detail: "새 보고 수신이 지연되고 있습니다." },
};

function reportOrVersion(row: DeviceRow, outage: CollectionOutage | null, suspended: boolean): Guidance | undefined {
  if (suspended) {
    return { area: "report", label: "보고 정지 확인", detail: "이 기기의 관리 보고가 정지돼 있습니다." };
  }
  if (outage?.site.id === row.site.id) {
    return { area: "report", label: "사업장 수집 확인", detail: "이 사업장에 수집 장애가 있어 현재 보고 상태를 확인할 수 없습니다." };
  }
  if (row.reportState !== "normal") return { ...reportChecks[row.reportState] };
  if (row.versionTarget?.state === "below") {
    const target = row.versionTarget.target;
    return {
      area: "version", label: "목표 버전 확인",
      detail: target === null ? "보고 버전이 목표 미달입니다." : `보고 버전이 목표 ${target}에 미달합니다.`,
    };
  }
}

function featureGuidance(id: FeatureId, status: FeatureCheck): Guidance {
  const [label, reason] = featureChecks[status];
  return { area: "features", label, detail: `${featureNames[id]} · ${reason}` };
}

function policyGuidance(module: PolicyModule, value: PolicyValue): Guidance {
  const [label, reason] = policyChecks[value];
  return { area: "policy", label, detail: `${featureNames[module]} · ${reason}` };
}

function normalGuidance(): Guidance {
  return { area: "report", label: "최근 보고 확인", detail: "최근 관리 보고가 정상 시간 범위에 수신됐습니다." };
}

export function deviceGuidance(row: DeviceRow, outage: CollectionOutage | null): Guidance {
  const check = reportOrVersion(row, outage, row.reportSuspended === true);
  if (check) return check;
  const feature = row.featureReport;
  if (feature && feature.status !== "available" &&
      !(feature.id === "core.host" && feature.status === "not-applicable")) {
    return featureGuidance(feature.id, feature.status);
  }
  if (row.policyReport) {
    if (isPolicyComparison(row.policyReport)) {
      return { area: "policy", label: "정책 대조 확인", detail: POLICY_REPORT_LABELS[row.policyReport] };
    }
    const [module, value] = row.policyReport.split(":") as [PolicyModule, PolicyValue | PolicyChange];
    if (value === "lower" || value === "changed" || value === "incomparable") {
      const [label, reason] = policyChangeChecks[value];
      return { area: "policy", label, detail: `${featureNames[module]} · ${reason}` };
    }
    return policyGuidance(module, value);
  }
  return normalGuidance();
}

function currentFeatureStatus(capability: DeviceRecord["capabilities"][number]): FeatureStatus | "unreported" {
  if (capability.available.kind === "missing") {
    return capability.available.reason === "not-collected" && capability.reportedStatus === undefined
      ? "unreported" : "unknown";
  }
  return capability.reportedStatus ?? "unreported";
}

export function detailGuidance(device: DeviceRecord): Guidance {
  const suspended = device.reportControl?.suspended ?? (device.reportSuspended === true);
  const check = reportOrVersion(device, device.collectionOutage, suspended);
  if (check) return check;

  for (const status of featurePriority) {
    const id = featureOrder.find(feature =>
      !(feature === "core.host" && status === "not-applicable" && controllerHost(device)) &&
      device.capabilities.some(
        capability => capability.id === feature && currentFeatureStatus(capability) === status,
      ),
    );
    if (id !== undefined) return featureGuidance(id, status);
  }

  const evidence = device.policyEvidence;
  if (evidence !== undefined) {
    for (const value of policyPriority) {
      const module = policyOrder.find(id => {
        const entry = evidence[id];
        return entry !== undefined && (entry === null ? "unknown" : entry.effective) === value;
      });
      if (module !== undefined) return policyGuidance(module, value);
    }
  }
  return normalGuidance();
}
