export const MAX_OCR_TEXT_LENGTH = 32_768;
export const MAX_OCR_QUERY_LENGTH = 256;

export function normalizeOcrText(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

// Literal, case-sensitive matches use the textarea's UTF-16 selection offsets.
export function ocrMatchOffsets(text: string, query: string): number[] {
  if (!query || query.length > MAX_OCR_QUERY_LENGTH || text.length > MAX_OCR_TEXT_LENGTH) return [];
  const offsets: number[] = [];
  for (let offset = text.indexOf(query); offset !== -1; offset = text.indexOf(query, offset + query.length)) {
    offsets.push(offset);
  }
  return offsets;
}
