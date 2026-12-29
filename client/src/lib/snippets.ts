export type Snippet = { id: string; text: string };
export type SnippetInputError = "empty" | "secret" | "invalidText";

const MAX_TEXT_LENGTH = 4096;
// Pairing codes can start with zero. Keep unlabelled numbers in ordinary prose.
const BARE_CODE = /^[^\S\r\n]*\d(?:[ \t-]*\d){5}[^\S\r\n]*$/m;
// pasteCodes splits twelve digits into two codes. Only join lines at that boundary.
const SIX_DIGITS = String.raw`\d(?:[^\p{L}\d\r\n]*\d){5}`;
const LABEL = String.raw`(?:\b(?:control|pairing)(?:[\s_-]*code)?|(?:제어|페어링)(?:\s*코드)?)`;
const COMBINED = String.raw`${SIX_DIGITS}[^\p{L}\d]*(?:${LABEL}[^\p{L}\d]*)?${SIX_DIGITS}`;
const BARE_COMBINED = new RegExp(String.raw`^[^\p{L}\d\r\n]*${COMBINED}[^\p{L}\d\r\n]*$`, "imu");
const LABELLED_COMBINED = new RegExp(String.raw`${LABEL}[^\p{L}\d]*${COMBINED}(?!\d)`, "iu");
const LABELLED_CODE = /(?:\b(?:control|pairing)[\s_-]*code|(?:제어|페어링)\s*코드)["']?\s*[:=]?\s*["']?\d(?:[ \t-]*\d){5}(?!\d)/iu;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9+/_=-]{8,}/i,
  /(?:^|[^\w])(?:[\w-]+[_-])?(?:pass(?:word|wd|phrase)?|pwd|(?:access|refresh|auth)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|private[_-]?key|access[_-]?key|authorization|cookie|otp|pin)["']?\s*[:=]\s*\S/i,
  /(?:비밀번호|암호|인증\s*코드)\s*[:=]\s*\S/u,
  /\b(?:gh[pousr]_|github_pat_|xox[baprs]-|(?:sk|rk)_(?:live|test)_|sk-(?:proj-)?)[\w-]{8,}/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+:[^\s/?#@]+@/i,
  /^(?=[\w+/=-]*[A-Za-z])(?=[\w+/=-]*\d)[\w+/=-]{24,}$/m,
];

export function snippetInputError(text: string): SnippetInputError | null {
  if (text.length > MAX_TEXT_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return "invalidText";
  const trimmed = text.trim();
  if (!trimmed) return "empty";
  const normalized = trimmed.normalize("NFKC");
  if (BARE_CODE.test(normalized) || LABELLED_CODE.test(normalized)) return "secret";
  if (BARE_COMBINED.test(normalized) || LABELLED_COMBINED.test(normalized)) return "secret";
  return SECRET_PATTERNS.some((pattern) => pattern.test(trimmed)) ? "secret" : null;
}

export function searchSnippets(entries: readonly Snippet[], query: string): readonly Snippet[] {
  const needle = query.trim().normalize().toLowerCase();
  return needle ? entries.filter(({ text }) => text.normalize().toLowerCase().includes(needle)) : entries;
}
