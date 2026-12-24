// Lazy route entry for `media.mic`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "media.mic" as const;
export { MicCapture } from "../../lib/mic.ts";
export type { MicError } from "../../lib/mic.ts";

export default function MediaMicSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-mic-surface="true" />;
}
