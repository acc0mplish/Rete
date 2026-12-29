export const loadWatermarkEntry = import.meta.env.VITE_RETE_SESSION_WATERMARK_PREVIEW === "1"
  ? () => import("../components/WatermarkStatus")
  : null;
