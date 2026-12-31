// Customer-only release metadata for the support portal download cards.
//
// There is no release-manifest server API in the provided contract, so the
// portal never fetches a remote manifest. Deployment HTML may explicitly opt in
// by embedding a same-origin JSON document in:
//   <script id="rete-customer-release-metadata" type="application/json">...</script>
// Without that opt-in document (or if any entry is malformed) every download
// stays unavailable. Only artifacts whose role is "customer" and whose
// URL/extension/OS/architecture/channel/version/signature all match are offered.

export const RELEASE_METADATA_SCRIPT_ID = "rete-customer-release-metadata";
export const RELEASE_METADATA_SCHEMA = "rete.support.customer-releases.v1";

export const RELEASE_PLATFORMS = ["windows", "macos", "linux"] as const;
export const RELEASE_ARCHES = ["x64", "arm64"] as const;
export const RELEASE_CHANNELS = ["stable", "beta"] as const;
export const RELEASE_ROLES = ["customer", "agent", "support", "admin"] as const;
export const SIGNATURE_ALGORITHMS = ["ed25519", "ecdsa-p256-sha256", "rsa-pss-sha256", "rsa-sha256"] as const;

export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];
export type ReleaseArch = (typeof RELEASE_ARCHES)[number];
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];
export type ReleaseRole = (typeof RELEASE_ROLES)[number];
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];

export interface ReleaseSignature {
  algorithm: SignatureAlgorithm;
  keyId: string;
  value: string;
}

export interface ReleasePackage {
  role: ReleaseRole;
  platform: ReleasePlatform;
  arch: ReleaseArch;
  channel: ReleaseChannel;
  version: string;
  fileName: string;
  href: string;
  sha256: string;
  signature: ReleaseSignature;
}

export interface CustomerRelease extends ReleasePackage {
  role: "customer";
}

export interface ReleaseCatalog {
  schema: typeof RELEASE_METADATA_SCHEMA;
  releases: readonly ReleasePackage[];
}

export interface ReleaseQuery {
  platform: string;
  arch: string;
  channel: string;
  version?: string;
}

export type ReleaseUnavailableReason =
  | "no-metadata"
  | "unsupported-environment"
  | "invalid-version"
  | "no-package"
  | "version-not-found"
  | "not-customer"
  | "ambiguous-package";

export type ReleaseSelection =
  | { status: "available"; release: CustomerRelease }
  | { status: "unavailable"; reason: ReleaseUnavailableReason };

export interface ReleaseMetadataHost {
  getElementById(id: string): {
    tagName?: string;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    textContent: string | null;
  } | null;
}

const PLATFORM_EXTENSIONS: Record<ReleasePlatform, readonly string[]> = {
  windows: [".exe", ".msi"],
  macos: [".dmg", ".pkg"],
  linux: [".appimage"],
};

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SIGNATURE_VALUE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const DOCUMENT_KEYS = ["schema", "releases"];
const RELEASE_KEYS = ["role", "platform", "arch", "channel", "version", "url", "sha256", "signature"];
const SIGNATURE_KEYS = ["algorithm", "keyId", "value"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isReleasePlatform(value: unknown): value is ReleasePlatform {
  return oneOf(RELEASE_PLATFORMS, value);
}

export function isReleaseArch(value: unknown): value is ReleaseArch {
  return oneOf(RELEASE_ARCHES, value);
}

export function isReleaseChannel(value: unknown): value is ReleaseChannel {
  return oneOf(RELEASE_CHANNELS, value);
}

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && SEMVER_PATTERN.test(value);
}

function parseSignature(value: unknown): ReleaseSignature | null {
  if (!isRecord(value) || !hasExactKeys(value, SIGNATURE_KEYS)) return null;
  const algorithm = value.algorithm;
  const keyId = value.keyId;
  const signatureValue = value.value;
  if (!oneOf(SIGNATURE_ALGORITHMS, algorithm)) return null;
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) return null;
  if (
    typeof signatureValue !== "string" ||
    signatureValue.length < 40 ||
    signatureValue.length > 2048 ||
    signatureValue.length % 4 !== 0 ||
    !SIGNATURE_VALUE_PATTERN.test(signatureValue)
  ) {
    return null;
  }
  return { algorithm, keyId, value: signatureValue };
}

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function resolveSameOriginArtifact(rawUrl: unknown, baseUrl: string, platform: ReleasePlatform): { href: string; fileName: string } | null {
  if (typeof rawUrl !== "string" || rawUrl === "" || rawUrl.trim() !== rawUrl || rawUrl.includes("\\")) return null;
  if (CONTROL_CHARACTER_PATTERN.test(rawUrl)) return null;
  if (rawUrl.startsWith("//")) return null;
  if (
    rawUrl.includes("/../") ||
    rawUrl.includes("/./") ||
    rawUrl.endsWith("/..") ||
    rawUrl.endsWith("/.")
  ) {
    return null;
  }
  let base: URL;
  let target: URL;
  try {
    base = new URL(baseUrl);
    target = new URL(rawUrl, base);
  } catch {
    return null;
  }
  if (base.protocol === "http:") {
    if (!isLoopbackHost(base.hostname)) return null;
  } else if (base.protocol !== "https:") {
    return null;
  }
  if (target.protocol !== base.protocol || target.origin !== base.origin) return null;
  if (target.username !== "" || target.password !== "" || target.search !== "" || target.hash !== "") return null;
  if (CONTROL_CHARACTER_PATTERN.test(target.pathname)) return null;
  if (!target.pathname.startsWith("/") || target.pathname.startsWith("//")) return null;
  const lowerPath = target.pathname.toLowerCase();
  const extensions = PLATFORM_EXTENSIONS[platform];
  if (!extensions.some((extension) => lowerPath.endsWith(extension))) return null;
  const fileName = target.pathname.slice(target.pathname.lastIndexOf("/") + 1);
  if (!FILE_NAME_PATTERN.test(fileName)) return null;
  return { href: target.pathname, fileName };
}

function parseRelease(value: unknown, baseUrl: string): ReleasePackage | null {
  if (!isRecord(value) || !hasExactKeys(value, RELEASE_KEYS)) return null;
  const role = value.role;
  const platform = value.platform;
  const arch = value.arch;
  const channel = value.channel;
  const version = value.version;
  const sha256 = value.sha256;
  if (!oneOf(RELEASE_ROLES, role)) return null;
  if (!isReleasePlatform(platform)) return null;
  if (!isReleaseArch(arch)) return null;
  if (!isReleaseChannel(channel)) return null;
  if (!isReleaseVersion(version)) return null;
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) return null;
  const signature = parseSignature(value.signature);
  if (!signature) return null;
  const artifact = resolveSameOriginArtifact(value.url, baseUrl, platform);
  if (!artifact) return null;
  return {
    role,
    platform,
    arch,
    channel,
    version,
    fileName: artifact.fileName,
    href: artifact.href,
    sha256,
    signature,
  };
}

export function parseSupportReleaseMetadata(raw: unknown, baseUrl: string): ReleaseCatalog | null {
  if (!isRecord(raw) || !hasExactKeys(raw, DOCUMENT_KEYS)) return null;
  if (raw.schema !== RELEASE_METADATA_SCHEMA) return null;
  if (!Array.isArray(raw.releases) || raw.releases.length === 0 || raw.releases.length > 100) return null;
  const releases: ReleasePackage[] = [];
  for (const entry of raw.releases) {
    const parsed = parseRelease(entry, baseUrl);
    if (!parsed) return null;
    releases.push(parsed);
  }
  return { schema: RELEASE_METADATA_SCHEMA, releases };
}

export function readOptedInReleaseMetadata(host: ReleaseMetadataHost, baseUrl: string): ReleaseCatalog | null {
  let node: ReturnType<ReleaseMetadataHost["getElementById"]>;
  try {
    node = host.getElementById(RELEASE_METADATA_SCRIPT_ID);
  } catch {
    return null;
  }
  if (!node) return null;
  if (node.tagName && node.tagName.toUpperCase() !== "SCRIPT") return null;
  if (node.getAttribute("type") !== "application/json") return null;
  if (node.hasAttribute("src")) return null;
  const text = node.textContent;
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    return parseSupportReleaseMetadata(JSON.parse(text) as unknown, baseUrl);
  } catch {
    return null;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Number(a) < Number(b) ? -1 : 1;
    if (aNumeric) return -1;
    if (bNumeric) return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function selectFromMatches(matches: readonly ReleasePackage[], wrongRoleAvailable: boolean): ReleaseSelection {
  const customerMatches = matches.filter((release): release is CustomerRelease => release.role === "customer");
  if (customerMatches.length === 0) {
    return { status: "unavailable", reason: wrongRoleAvailable ? "not-customer" : "no-package" };
  }
  const [first] = customerMatches;
  if (!first) return { status: "unavailable", reason: "no-package" };
  let top: CustomerRelease = first;
  for (const release of customerMatches) {
    if (compareSemver(release.version, top.version) > 0) top = release;
  }
  const topMatches = customerMatches.filter((release) => compareSemver(release.version, top.version) === 0);
  const [selected] = topMatches;
  if (topMatches.length !== 1 || !selected) return { status: "unavailable", reason: "ambiguous-package" };
  return { status: "available", release: selected };
}

export function selectCustomerRelease(catalog: ReleaseCatalog | null | undefined, query: ReleaseQuery): ReleaseSelection {
  if (!catalog) return { status: "unavailable", reason: "no-metadata" };
  const { platform, arch, channel, version } = query;
  if (!isReleasePlatform(platform) || !isReleaseArch(arch) || !isReleaseChannel(channel)) {
    return { status: "unavailable", reason: "unsupported-environment" };
  }
  if (version !== undefined && !isReleaseVersion(version)) {
    return { status: "unavailable", reason: "invalid-version" };
  }
  const sameEnvironment = catalog.releases.filter(
    (release) => release.platform === platform && release.arch === arch && release.channel === channel,
  );
  if (sameEnvironment.length === 0) return { status: "unavailable", reason: "no-package" };
  if (version !== undefined) {
    const requested = sameEnvironment.filter((release) => release.version === version);
    if (requested.length === 0) return { status: "unavailable", reason: "version-not-found" };
    return selectFromMatches(requested, requested.some((release) => release.role !== "customer"));
  }
  return selectFromMatches(sameEnvironment, sameEnvironment.some((release) => release.role !== "customer"));
}
