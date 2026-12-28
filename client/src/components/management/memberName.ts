export function validMemberName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 80 &&
    value === value.trim() && !/[\p{Cc}\p{Cs}\uFFFD]/u.test(value);
}

export function matchesMemberName(label: string, name: string): boolean {
  return label.normalize("NFC").toLowerCase().includes(name.normalize("NFC").toLowerCase());
}
