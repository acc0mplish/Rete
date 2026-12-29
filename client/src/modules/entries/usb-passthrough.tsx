import { type UsbDeviceStatus, usbStatusDisplay } from "../../lib/usb-passthrough.ts";

export function UsbSerialDeviceStatus({ status, locale }: {
  status: UsbDeviceStatus;
  locale: "en" | "ko";
}) {
  const { label, measurement } = usbStatusDisplay(status, locale);
  return (
    <div role="status" lang={locale}>
      <span>{label}</span>
      {measurement && <span> · {measurement}</span>}
    </div>
  );
}
