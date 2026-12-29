const fingerprintPattern = /^[0-9a-f]{64}$/;

export function enrollmentFingerprint(
  input: string,
  expected: string,
): "empty" | "invalid" | "different" | "match" {
  if (input === "") return "empty";
  if (input.length !== 64 || expected.length !== 64 ||
    !fingerprintPattern.test(input) || !fingerprintPattern.test(expected)) return "invalid";
  return input === expected ? "match" : "different";
}
