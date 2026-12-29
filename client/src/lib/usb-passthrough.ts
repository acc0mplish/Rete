type Locale = "en" | "ko";
type Translation = readonly [en: string, ko: string];

const translations = {
  pending: ["Awaiting approval", "승인 대기"],
  active: ["Instrument connected", "계측기 연결됨"],
  disconnected: ["Instrument disconnected", "계측기 분리됨"],
  revoked: ["Approval revoked", "승인 회수됨"],
  securityKey: ["Security keys are blocked", "보안키 차단됨"],
  dongle: ["Dongles are blocked", "동글 차단됨"],
  storage: ["Storage devices are blocked", "저장 장치 차단됨"],
  hid: ["Human interface devices are blocked", "HID 장치 차단됨"],
  composite: ["Composite devices are blocked", "복합 장치 차단됨"],
  isochronous: ["Isochronous devices are blocked", "등시성 장치 차단됨"],
  policyDenied: ["Blocked by policy", "정책으로 차단됨"],
  featureDisabled: ["Preview feature disabled", "미리보기 기능 꺼짐"],
  runtimeDisabled: ["Preview disabled in settings", "설정에서 미리보기 꺼짐"],
  freeTierRequired: ["Free tier required", "무료 등급 필요"],
  unsupportedPeer: ["Both endpoints must support the preview", "양단의 미리보기 지원 필요"],
  auditUnavailable: ["Audit unavailable", "감사 기록 불가"],
  wrongScope: ["Approval does not cover this path", "이 경로에 대한 승인 없음"],
  notApproved: ["Approval required", "승인 필요"],
  alreadyAttached: ["An instrument is already attached", "계측기가 이미 연결됨"],
  alreadyApproved: ["This connection is already approved", "이미 승인된 연결"],
  staleGeneration: ["Connection replaced", "연결 교체됨"],
  invalidMeasurement: ["Invalid measurement", "계측값이 유효하지 않음"],
  unknownDevice: ["Unknown devices are blocked", "알 수 없는 장치 차단됨"],
  unknown: ["Instrument unavailable", "계측기 사용 불가"],
} as const satisfies Record<string, Translation>;

export interface SyntheticSerialDevice {
  readonly kind: "syntheticSerialInstrument";
}

export function filterSyntheticSerialDevices(
  devices: readonly unknown[],
): SyntheticSerialDevice[] {
  return devices.filter((device): device is SyntheticSerialDevice =>
    typeof device === "object" && device !== null && Object.hasOwn(device, "kind") &&
    "kind" in device && device.kind === "syntheticSerialInstrument");
}

export type UsbDeviceStatus =
  | { state: "pending" | "disconnected" | "revoked" }
  | { state: "active"; measurement?: unknown }
  | { state: "rejected"; reason: unknown };

const units = { volt: "V", ampere: "A", celsius: "°C" } as const;
const maxAbsMilliunits = 1_000_000_000;

export type UsbMeasurement = Readonly<{ milliunits: number; unit: keyof typeof units }>;

export function readUsbMeasurement(measurement: unknown): UsbMeasurement | undefined {
  if (typeof measurement !== "object" || measurement === null ||
      !("milliunits" in measurement) || !("unit" in measurement)) {
    return undefined;
  }
  const { milliunits, unit } = measurement;
  if (typeof milliunits !== "number" || !Number.isInteger(milliunits) ||
      Math.abs(milliunits) > maxAbsMilliunits ||
      typeof unit !== "string" || !Object.hasOwn(units, unit)) {
    return undefined;
  }
  return { milliunits, unit: unit as keyof typeof units };
}

function formatMeasurement(measurement: unknown, locale: Locale): string | undefined {
  const sample = readUsbMeasurement(measurement);
  if (!sample) return undefined;
  const value = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(sample.milliunits / 1000);
  return `${value} ${units[sample.unit]}`;
}

export function usbStatusDisplay(status: unknown, locale: Locale): {
  label: string;
  measurement?: string;
} {
  const language = locale === "ko" ? 1 : 0;
  if (typeof status !== "object" || status === null || !("state" in status)) {
    return { label: translations.unknown[language] };
  }
  switch (status.state) {
    case "pending":
    case "disconnected":
    case "revoked":
      return { label: translations[status.state][language] };
    case "active": {
      const measurement = "measurement" in status
        ? formatMeasurement(status.measurement, language === 1 ? "ko" : "en")
        : undefined;
      return { label: translations.active[language], measurement };
    }
    case "rejected": {
      const reason = "reason" in status ? status.reason : undefined;
      if (typeof reason === "string" && reason !== "active" && reason !== "pending" &&
          Object.hasOwn(translations, reason)) {
        return { label: translations[reason as keyof typeof translations][language] };
      }
      return { label: translations.unknown[language] };
    }
    default:
      return { label: translations.unknown[language] };
  }
}
