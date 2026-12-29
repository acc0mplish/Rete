import { snippetInputError, type Snippet, type SnippetInputError } from "./snippets.ts";

export const SNIPPETS_KEY = "rete.local-snippets.v1";
const MAX_ENTRIES = 50;
const MAX_STORAGE_LENGTH = 1_300_000;

type SnippetStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type ReadResult = { entries: Snippet[] } | { error: "storage" };
type ChangeResult = { entries: Snippet[] } | { error: SnippetInputError | "storage" | "full" | "changed" };
type Change = { text: string; previous?: Snippet } | { remove: Snippet };

function isSnippet(value: unknown): value is Snippet {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string" && /^[a-f0-9]{32}$/.test(value.id)
    && "text" in value && typeof value.text === "string" && snippetInputError(value.text) === null;
}

export function readSnippets(storage: SnippetStorage): ReadResult {
  try {
    const raw = storage.getItem(SNIPPETS_KEY);
    if (raw === null) return { entries: [] };
    if (raw.length > MAX_STORAGE_LENGTH) return { error: "storage" };
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values) || values.length > MAX_ENTRIES) return { error: "storage" };
    const seen = new Set<string>();
    const entries = [];
    for (const value of values) {
      if (isSnippet(value) && !seen.has(value.id)) {
        entries.push({ id: value.id, text: value.text });
        seen.add(value.id);
      }
    }
    return { entries };
  } catch {
    return { error: "storage" };
  }
}

export function changeSnippets(storage: SnippetStorage, change: Change): ChangeResult {
  if ("text" in change) {
    const error = snippetInputError(change.text);
    if (error) return { error };
  }

  const current = readSnippets(storage);
  if ("error" in current) return current;

  const { entries } = current;
  const previous = "remove" in change ? change.remove : change.previous;
  const index = previous ? entries.findIndex(({ id, text }) => id === previous.id && text === previous.text) : -1;
  if (previous && index === -1) return { error: "changed" };

  try {
    if ("remove" in change) {
      entries.splice(index, 1);
    } else if (previous) {
      entries[index] = { id: previous.id, text: change.text };
    } else {
      if (entries.length >= MAX_ENTRIES) return { error: "full" };
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      entries.unshift({ id, text: change.text });
    }

    if (entries.length) storage.setItem(SNIPPETS_KEY, JSON.stringify(entries));
    else storage.removeItem(SNIPPETS_KEY);
    return { entries };
  } catch {
    return { error: "storage" };
  }
}
