// Keep the capture import behind a compile-time opt-in so disabled builds emit no capture chunk.
export const loadRegionCapture = import.meta.env.RETE_REGION_CAPTURE_INCLUDED === true
  ? () => import("../components/RegionCapture")
  : null;

export const loadRegionCaptureEntry = loadRegionCapture;
export const loadLocalRegionCapture = loadRegionCapture;
export const regionCaptureBuildEnabled = import.meta.env.RETE_REGION_CAPTURE_INCLUDED === true;

export const loadSessionRegionCapture = import.meta.env.RETE_REGION_CAPTURE_INCLUDED === true
  ? () => import("../components/SessionRegionCapture")
  : null;
