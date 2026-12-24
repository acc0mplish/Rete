// Lazy route entry for `net.port-forward` (M0 boundary; full UI lands with M5).
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "net.port-forward" as const;

export default function NetPortForwardSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-port-forward="true" />;
}
