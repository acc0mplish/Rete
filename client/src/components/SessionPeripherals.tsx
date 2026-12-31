import type { Lang } from "../lib/i18n";
import type {
  SessionPeripheralDeviceState,
  SessionPeripheralSnapshot,
} from "../lib/session-peripheral";
import "./peripheralConsent.css";

type Translation = readonly [en: string, ko: string];
type Module = SessionPeripheralDeviceState["module"];
type Approval = SessionPeripheralDeviceState["approval"];
type Occupancy = SessionPeripheralDeviceState["occupancy"];

const copy = {
  title: ["Peripheral devices", "주변 장치"],
} as const satisfies Record<string, Translation>;

const moduleCopy = {
  "media.mic": ["Microphone", "마이크"],
  "media.camera": ["Camera", "카메라"],
  "input.gamepad": ["Gamepad", "게임패드"],
} as const satisfies Record<Module, Translation>;

const moduleKey: Record<Module, string> = {
  "media.mic": "mic",
  "media.camera": "camera",
  "input.gamepad": "gamepad",
};

const approvalCopy = {
  none: ["Not requested", "요청 없음"],
  pending: ["Approval requested", "승인 요청됨"],
  approved: ["Approved", "승인됨"],
  denied: ["Denied", "거절됨"],
  expired: ["Expired", "만료됨"],
  revoked: ["Approval revoked", "승인 회수됨"],
} as const satisfies Record<Approval, Translation>;

const occupancyCopy = {
  free: ["Returned", "반환됨"],
  self: ["In use", "사용 중"],
  other: ["Busy (another session)", "다른 세션에서 사용 중"],
} as const satisfies Record<Occupancy, Translation>;

export interface SessionPeripheralsProps {
  readonly lang: Lang;
  readonly snapshot: SessionPeripheralSnapshot | null;
}

export default function SessionPeripherals({ lang, snapshot }: SessionPeripheralsProps) {
  if (!snapshot || snapshot.devices.length === 0) return null;
  const korean = lang === "ko";
  const pick = (pair: Translation) => pair[korean ? 1 : 0];
  return (
    <section className="peripheral-consent session-peripherals" data-testid="session-peripheral-status"
      aria-label={pick(copy.title)}>
      <div className="row-text">
        <div className="row-title">{pick(copy.title)}</div>
        <ul className="peripheral-consent__list">
          {snapshot.devices.map((device) => (
            <li className="peripheral-consent__device" key={device.module}
              data-testid={`session-peripheral-${moduleKey[device.module]}`}
              data-module={device.module}
              data-approval={device.approval}
              data-occupancy={device.occupancy}
              data-revoked={device.revoked ? "true" : "false"}>
              <div className="peripheral-consent__head">
                <span className="peripheral-consent__kind">{pick(moduleCopy[device.module])}</span>
              </div>
              <div className="peripheral-consent__status" role="status" aria-live="polite">
                <div data-testid={`session-peripheral-approval-${moduleKey[device.module]}`}>
                  {pick(approvalCopy[device.approval])}
                </div>
                <div className="peripheral-consent__occupancy"
                  data-testid={`session-peripheral-occupancy-${moduleKey[device.module]}`}>
                  {pick(occupancyCopy[device.occupancy])}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
