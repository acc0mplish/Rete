export function parseTagInput(input: string): string[] | null {
  if (!input.trim()) return [];
  if (/[\p{Cc}\p{Cs}]/u.test(input)) return null;

  const parts = input.split(",");
  if (parts.length > 10) return null;

  const tags = new Set<string>();
  for (const part of parts) {
    const tag = part.trim().normalize("NFC");
    if (!tag || [...tag].length > 32 || tags.has(tag)) return null;
    tags.add(tag);
  }
  return [...tags];
}

export function tagChange(input: string | undefined, current?: readonly string[]): string[] | null | undefined {
  if (input === undefined) return undefined;
  const tags = parseTagInput(input);
  if (tags === null || current === undefined) return tags;
  if (tags.length === current.length && tags.every((tag, index) => tag === current[index])) return undefined;
  return tags;
}

export function formatDeviceTags(tags?: readonly string[]): string {
  return tags?.length ? tags.join(", ") : "미지정";
}
