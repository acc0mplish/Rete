// Optional local entry. Callers mount it only after loading an enabled build.
export const loadOcrEntry = import.meta.env.VITE_RETE_SCREEN_OCR === "1"
  ? () => import("../components/ScreenOcr")
  : null;
