// 中转服务器设置的检查（桌面版的控制台里改服务器地址和证书指纹，见 AppMenu.tsx 的 ServerForm）。
// 规则和 Rust 端的 config::ServerChoice::new、Android 设置里的 validServer 相同：Rust 端会再检查一遍。

/** 主机名里不能有的：空白和控制字符 */
const BAD_HOST_CHAR = /[\s\u0000-\u001f\u007f-\u009f]/;

/** Relay address host:port: use port 1–65535, no whitespace in the host, and bracket IPv6 ([2001:db8::1]:7383). */
export function validServer(value: string): boolean {
  const s = value.trim();
  if (s.includes("://")) return false;
  const i = s.lastIndexOf(":");
  if (i <= 0) return false;
  const host = s.slice(0, i);
  const port = s.slice(i + 1);
  if (!/^\d+$/.test(port)) return false;
  const n = Number(port);
  if (n < 1 || n > 65535) return false;
  if (BAD_HOST_CHAR.test(host)) return false;
  const bracketed = host.startsWith("[");
  return bracketed === host.endsWith("]") && (bracketed || !host.includes(":"));
}

/**
 * Normalize a certificate pin to 64 lowercase hex digits. Blank input returns "".
 * Invalid input returns null.
 */
export function normalizeFingerprint(value: string): string | null {
  // Match Rust's is_ascii_whitespace, which excludes vertical tab.
  const unspaced = value.replace(/[ \t\n\f\r]/g, "");
  if (unspaced === "") return "";
  if (/[^0-9a-fA-F:]/.test(unspaced)) return null;
  const hex = unspaced.replace(/:/g, "").toLowerCase();
  return hex.length === 64 ? hex : null;
}
