import { useId } from "react";
import { UsbSerialDeviceStatus } from "../modules/entries/usb-passthrough.tsx";
import { usbStatusDisplay } from "../lib/usb-passthrough.ts";
import {
  canAttachSerialPreview, serialPreviewStatus, unsupportedUsbKinds,
  type SerialPreviewEvent, type SerialPreviewState,
} from "../lib/usb-preview-policy.ts";
import "./management/klic.css";
import "./serialPreview.css";

export { createSerialPreview, updateSerialPreview } from "../lib/usb-preview-policy.ts";

const copy = {
  en: {
    title: "Synthetic serial preview",
    device: "Allowed device: synthetic serial instrument",
    unsupported: "Unsupported devices",
    attach: "Connect synthetic instrument",
    approve: "Confirm this connection",
    revoke: "Revoke approval",
    detach: "Unplug instrument",
  },
  ko: {
    title: "합성 직렬 미리보기",
    device: "허용 장치: 합성 직렬 계측기",
    unsupported: "지원하지 않는 장치",
    attach: "합성 계측기 연결",
    approve: "이 연결 확인",
    revoke: "승인 회수",
    detach: "계측기 분리",
  },
} as const;

const device = { kind: "syntheticSerialInstrument" } as const;

export default function SerialPreview({ state, dispatch, locale }: {
  state: SerialPreviewState;
  dispatch: (event: SerialPreviewEvent) => void;
  locale: "en" | "ko";
}) {
  const heading = useId();
  const labels = copy[locale];
  const status = serialPreviewStatus(state);
  const generation = state.attachment?.generation;
  const attach = { type: "attach", device } as const;

  return (
    <section className="rete-ms serial-preview" lang={locale} aria-labelledby={heading}>
      <h2 id={heading}>{labels.title}</h2>
      <p>{labels.device}</p>
      <UsbSerialDeviceStatus status={status} locale={locale} />
      <div className="serial-preview-actions">
        {canAttachSerialPreview(state) && <button type="button" onClick={() => dispatch(attach)}>{labels.attach}</button>}
        {generation !== undefined && (
          <>
            {status.state === "pending" && (
              <button type="button" onClick={() => dispatch({ type: "approve", generation })}>{labels.approve}</button>
            )}
            {status.state === "active" && (
              <button type="button" onClick={() => dispatch({ type: "revoke", generation })}>{labels.revoke}</button>
            )}
            <button type="button" onClick={() => dispatch({ type: "unplug", generation })}>{labels.detach}</button>
          </>
        )}
      </div>
      <details>
        <summary>{labels.unsupported}</summary>
        <ul>
          {unsupportedUsbKinds.map(reason => (
            <li key={reason}>{usbStatusDisplay({ state: "rejected", reason }, locale).label}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}
