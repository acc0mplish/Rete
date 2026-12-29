import { snippetInputError } from "./snippets.ts";

export type DraftInsertion = { value: string; caret: number };

export function insertSnippet(
  value: string,
  start: number,
  end: number,
  snippet: string,
): DraftInsertion | null {
  if (snippetInputError(snippet)) return null;

  // Textarea selections use UTF-16 offsets in an LF-normalized value.
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > value.length) {
    return null;
  }
  const text = snippet.replace(/\r\n?/g, "\n");
  return { value: value.slice(0, start) + text + value.slice(end), caret: start + text.length };
}
