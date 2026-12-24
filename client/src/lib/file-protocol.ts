// Small clipboard-file protocol helpers shared with the main bundle.
// Keeping them out of `files.ts` lets the clipboard.files implementation stay
// in its lazy module chunk.
import type { FileError } from "./api.ts";

/** FileError values on the wire (binary file content errors, see console.rs). */
export const FILE_ERRORS: FileError[] = [
  "notFound",
  "denied",
  "changed",
  "io",
  "tooLarge",
  "expired",
  "invalid",
  "busy",
  "tooMany",
  "closed",
];

/** Paste key (Ctrl+V, Cmd+V on Mac, Shift+Insert). */
export function isPasteKey(e: KeyboardEvent): boolean {
  return (e.code === "KeyV" && (e.ctrlKey || e.metaKey) && !e.altKey) || (e.code === "Insert" && e.shiftKey);
}
