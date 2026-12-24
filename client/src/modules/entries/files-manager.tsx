// Lazy route entry for `files.manager` (M0 boundary; full UI lands with M5).
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "files.manager" as const;

export default function FilesManagerSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-files-manager="true" />;
}
