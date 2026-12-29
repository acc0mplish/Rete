// Lazy route entry for `clipboard.text-image`.
import ClipboardAccess, { type ClipboardAccessProps } from "../../components/ClipboardAccess.tsx";
import type { ModuleSurfaceProps } from "../entry-types.ts";

export { createClipboardTransfer } from "../../lib/clipboard-transfer.ts";

export const moduleId = "clipboard.text-image" as const;

export default function ClipboardTextImageSurface(props: ModuleSurfaceProps & ClipboardAccessProps) {
  return <div className="module-surface" data-module-id={moduleId} data-clipboard-text-image="true">
    <ClipboardAccess types={["text", "image"]} transfer={props.transfer} lang={props.lang} />
  </div>;
}
