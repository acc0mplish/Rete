// Lazy route entry for `session.recording` (M0 boundary; full UI lands with M6).
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "session.recording" as const;

export default function SessionRecordingSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-recording-surface="true" />;
}
