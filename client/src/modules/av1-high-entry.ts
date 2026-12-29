export async function loadLocalAv1HighTransition() {
  if (import.meta.env.VITE_RETE_COLOR_MODE === "1" &&
      import.meta.env.VITE_RETE_COLOR_MODE_POLICY === "allow" &&
      import.meta.env.VITE_RETE_AV1_HIGH_SYNTHETIC === "1") {
    return import("../lib/av1-high-transition.ts");
  }
  return null;
}
