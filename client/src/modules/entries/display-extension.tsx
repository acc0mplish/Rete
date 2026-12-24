// Lazy route entry for `display.extension`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "display.extension" as const;
export { ExtensionPositionPicker } from "../../components/ExtensionPositionPicker";

export default function DisplayExtensionSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-display-extension="true" />;
}
