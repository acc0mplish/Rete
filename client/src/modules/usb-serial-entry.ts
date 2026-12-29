export const loadSerialPreview = import.meta.env.VITE_RETE_USB_SERIAL_PREVIEW === "1"
  ? () => import("../components/SerialPreview.tsx")
  : null;
