// Lazy route entry for `clipboard.files`.
import ClipboardAccess, { type ClipboardAccessProps } from "../../components/ClipboardAccess.tsx";
import type { ModuleSurfaceProps } from "../entry-types.ts";

export { createClipboardTransfer } from "../../lib/clipboard-transfer.ts";

export const moduleId = "clipboard.files" as const;
export { LocalFiles, download, FILE_ERRORS, ZipWriter, crc32 } from "../../lib/files.ts";

export default function ClipboardFilesSurface(props: ModuleSurfaceProps & ClipboardAccessProps) {
  return <div className="module-surface" data-module-id={moduleId} data-clipboard-files="true">
    <ClipboardAccess types={["file"]} transfer={props.transfer} lang={props.lang} />
  </div>;
}
