// Lazy route entry for `clipboard.text-image`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "clipboard.text-image" as const;

export default function ClipboardTextImageSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-clipboard-text-image="true" />;
}
