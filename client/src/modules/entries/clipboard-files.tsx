// Lazy route entry for `clipboard.files`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "clipboard.files" as const;
export { LocalFiles, download, FILE_ERRORS, ZipWriter, crc32 } from "../../lib/files.ts";

export default function ClipboardFilesSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-clipboard-files="true" />;
}
