import type { Lang } from "../lib/i18n";
import type { PeripheralKind } from "../lib/peripheral-occupancy";
import type {
  PeripheralBlockReason,
  PeripheralConsentState,
  PeripheralSnapshot,
} from "../lib/peripheral-consent";
import "./peripheralConsent.css";

type Translation = readonly [en: string, ko: string];
export type PeripheralAction = "approve" | "reject" | "revoke" | "release";

const copy = {
  title: ["Peripheral device consent", "주변 장치 사용 승인"],
  description: [
    "Synthetic microphones, cameras, and peripherals carry media only after approval and while this session holds the device.",
    "합성 마이크·카메라·주변 장치는 승인 후 이 세션이 기기를 점유하는 동안에만 미디어가 전달됩니다.",
  ],
  empty: ["No synthetic devices are registered.", "등록된 합성 장치가 없습니다."],
  held: ["Device occupied", "기기 점유 중"],
} as const satisfies Record<string, Translation>;

const kindCopy = {
  microphone: ["Synthetic microphone", "합성 마이크"],
  camera: ["Synthetic camera", "합성 카메라"],
  peripheral: ["Synthetic peripheral", "합성 주변 장치"],
} as const satisfies Record<PeripheralKind, Translation>;

const shortKindCopy = {
  microphone: ["microphone", "마이크"],
  camera: ["camera", "카메라"],
  peripheral: ["peripheral", "주변 장치"],
} as const satisfies Record<PeripheralKind, Translation>;

const stateCopy = {
  pending: ["Awaiting approval", "승인 대기"],
  approved: ["Approved", "승인됨"],
  rejected: ["Rejected", "거절됨"],
  revoked: ["Approval revoked", "승인 회수됨"],
} as const satisfies Record<PeripheralConsentState, Translation>;

const reasonCopy = {
  "unknown-device": ["Unknown device", "알 수 없는 장치"],
  "invalid-request": ["Invalid request", "잘못된 요청"],
  "driver-missing": ["Driver unavailable", "드라이버 없음"],
  "policy-blocked": ["Blocked by policy", "정책으로 차단됨"],
  "consent-required": ["Approval required", "승인 필요"],
  rejected: ["Approval rejected", "승인 거절됨"],
  revoked: ["Approval revoked", "승인 회수됨"],
  "in-use": ["In use by another session", "다른 세션이 사용 중"],
  released: ["Occupancy released", "점유 해제됨"],
} as const satisfies Record<PeripheralBlockReason, Translation>;

const actionCopy = {
  approve: ["Approve", "승인"],
  reject: ["Reject", "거절"],
  revoke: ["Revoke", "승인 회수"],
  release: ["Release", "점유 해제"],
} as const satisfies Record<PeripheralAction, Translation>;

export interface PeripheralConsentProps {
  readonly lang: Lang;
  readonly devices: readonly PeripheralSnapshot[];
  readonly onApprove?: (deviceId: string) => void;
  readonly onReject?: (deviceId: string) => void;
  readonly onRevoke?: (deviceId: string) => void;
  readonly onRelease?: (deviceId: string) => void;
}

function availableActions(device: PeripheralSnapshot): PeripheralAction[] {
  const list: PeripheralAction[] = [];
  if (device.consent === "pending") list.push("approve", "reject");
  else if (device.consent === "approved") list.push("revoke");
  else list.push("approve");
  if (device.occupancy === "self") list.push("release");
  return list;
}

export default function PeripheralConsent({
  lang,
  devices,
  onApprove,
  onReject,
  onRevoke,
  onRelease,
}: PeripheralConsentProps) {
  const korean = lang === "ko";
  const pick = (pair: Translation) => pair[korean ? 1 : 0];
  const handlers: Record<PeripheralAction, ((deviceId: string) => void) | undefined> = {
    approve: onApprove,
    reject: onReject,
    revoke: onRevoke,
    release: onRelease,
  };

  return (
    <section className="row peripheral-consent" data-testid="peripheral-consent"
      aria-labelledby="peripheral-consent-title">
      <div className="row-text">
        <div className="row-title" id="peripheral-consent-title">{pick(copy.title)}</div>
        <div className="row-desc">{pick(copy.description)}</div>
        {devices.length === 0 ? (
          <div className="peripheral-consent__empty" role="status">{pick(copy.empty)}</div>
        ) : (
          <ul className="peripheral-consent__list">
            {devices.map((device) => {
              const kindLabel = pick(kindCopy[device.kind]);
              const shortKind = pick(shortKindCopy[device.kind]);
              const stateLabel = pick(stateCopy[device.consent]);
              return (
                <li className="peripheral-consent__device" key={device.id}
                  data-testid={`peripheral-device-${device.id}`}
                  data-consent={device.consent} data-occupancy={device.occupancy}>
                  <div className="peripheral-consent__head">
                    <span className="peripheral-consent__kind">{kindLabel}</span>
                    <span className="peripheral-consent__id">{device.id}</span>
                  </div>
                  <div className="peripheral-consent__status" role="status" aria-live="polite">
                    <div data-testid={`peripheral-state-${device.id}`}>{stateLabel}</div>
                    {device.blocked && (
                      <div className="peripheral-consent__reason"
                        data-testid={`peripheral-reason-${device.id}`}
                        data-reason={device.blocked}>{pick(reasonCopy[device.blocked])}</div>
                    )}
                    {!device.blocked && device.occupancy === "self" && (
                      <div className="peripheral-consent__occupancy"
                        data-testid={`peripheral-occupancy-${device.id}`}>{pick(copy.held)}</div>
                    )}
                  </div>
                  <div className="peripheral-consent__actions">
                    {availableActions(device).map((action) => {
                      const handler = handlers[action];
                      const label = pick(actionCopy[action]);
                      const accessible = korean ? `${shortKind} ${label}` : `${label} ${shortKind}`;
                      return (
                        <button type="button" key={action}
                          data-testid={`peripheral-${action}-${device.id}`}
                          aria-label={accessible} disabled={!handler}
                          onClick={() => handler?.(device.id)}>
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
