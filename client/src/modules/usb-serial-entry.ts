export const loadSerialPreview = import.meta.env.VITE_RETE_USB_SERIAL_PREVIEW === "1"
  ? async () => {
      const [preview, instrument] = await Promise.all([
        import("../components/SerialPreview.tsx"),
        import("../lib/serial-instrument-session.ts"),
      ]);
      return { ...preview, ...instrument };
    }
  : null;
