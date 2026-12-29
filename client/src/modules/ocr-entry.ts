// The compile-time branch keeps the OCR implementation out of excluded artifacts.
export const loadOcrEntry = import.meta.env.VITE_RETE_SCREEN_OCR === "1"
  ? () => import("../components/ScreenOcrBoundary")
  : null;
