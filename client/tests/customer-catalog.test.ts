import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_METADATA_SCHEMA,
  RELEASE_METADATA_SCRIPT_ID,
  parseSupportReleaseMetadata,
} from "../src/support/releaseMetadata.ts";
import { releasePayload } from "../../integration/management/server/customer-release.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/publish-customer-catalog.ts", import.meta.url));
const BASE_URL = "https://release.invalid";
const INDEX_HTML = "<!doctype html><html><head><title>Support</title></head><body>Support</body></html>";
const ARTIFACT_BYTES = Buffer.from([0x00, 0xff, 0x10, 0x7f, 0x80, 0x3c, 0x2f, 0x68, 0x65, 0x61, 0x64, 0x3e, 0x0a]);
const SIGNATURE_ALGORITHM = "ed25519";
const KEY_ID = "release-key-1";
const KEY_FILE_ENV = "RETE_CUSTOMER_RELEASE_KEY_FILE";

// Ephemeral, test-only keys; never real release keys.
const { publicKey: PUBLIC_KEY, privateKey: PRIVATE_KEY } = generateKeyPairSync("ed25519");
const { privateKey: UNTRUSTED_PRIVATE_KEY } = generateKeyPairSync("ed25519");
const PUBLIC_KEY_PEM = PUBLIC_KEY.export({ type: "spki", format: "pem" }).toString();

type Fixture = {
  root: string;
  dist: string;
  downloads: string;
  support: string;
  index: string;
  artifact: string;
  catalog: string;
  keyFile: string;
};

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signRelease(fields: Record<string, unknown>, privateKey = PRIVATE_KEY): { algorithm: string; keyId: string; value: string } {
  const draft = { ...fields, signature: { algorithm: SIGNATURE_ALGORITHM, keyId: KEY_ID, value: "" } };
  const payload = releasePayload(draft as Parameters<typeof releasePayload>[0]);
  return { algorithm: SIGNATURE_ALGORITHM, keyId: KEY_ID, value: sign(null, payload, privateKey).toString("base64") };
}

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { signature: signatureOverride, ...fields } = overrides;
  const base = {
    role: "customer",
    platform: "linux",
    arch: "x64",
    channel: "stable",
    version: "1.2.3",
    url: "/downloads/rete-linux.AppImage",
    sha256: sha256(ARTIFACT_BYTES),
    ...fields,
  };
  return { ...base, signature: signatureOverride ?? signRelease(base) };
}

function corruptSignature(source: Record<string, unknown> = release()): Record<string, unknown> {
  const signature = source.signature as { algorithm: string; keyId: string; value: string };
  // Flip one base64 character so the shape stays valid while the signature is wrong.
  const head = signature.value[0] === "A" ? "B" : "A";
  return { ...signature, value: `${head}${signature.value.slice(1)}` };
}

function setup(
  t: TestContext,
  releases: Record<string, unknown>[],
  options: { indexHtml?: string | null; artifactBytes?: Buffer | null } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rete-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "dist");
  const downloads = join(dist, "downloads");
  const support = join(dist, "support");
  mkdirSync(downloads, { recursive: true });
  mkdirSync(support, { recursive: true });
  const index = join(support, "index.html");
  if (options.indexHtml !== null) writeFileSync(index, options.indexHtml ?? INDEX_HTML);
  const artifact = join(downloads, "rete-linux.AppImage");
  if (options.artifactBytes !== null) writeFileSync(artifact, options.artifactBytes ?? ARTIFACT_BYTES);
  const catalog = join(root, "trusted-catalog.json");
  writeFileSync(catalog, JSON.stringify({ schema: RELEASE_METADATA_SCHEMA, releases }));
  // Public key lives beside (not inside) dist; the publisher only gets its path.
  const keyFile = join(root, "customer-release-public-key.pem");
  writeFileSync(keyFile, PUBLIC_KEY_PEM);
  return { root, dist, downloads, support, index, artifact, catalog, keyFile };
}

function run(f: Fixture, options: { keyFile?: string | null } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.keyFile === null) delete env[KEY_FILE_ENV];
  else env[KEY_FILE_ENV] = options.keyFile ?? f.keyFile;
  return spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, f.dist, f.catalog], {
    encoding: "utf8",
    env,
  });
}

function snapshot(f: Fixture) {
  return {
    index: existsSync(f.index) ? readFileSync(f.index, "utf8") : null,
    supportEntries: readdirSync(f.support).sort(),
  };
}

function expectFailure(f: Fixture, label: string): void {
  const before = snapshot(f);
  const result = run(f);
  assert.notEqual(result.status, 0, `${label} should be rejected`);
  assert.deepEqual(snapshot(f), before, `${label} must not change output`);
}

test("publishes validated customer metadata before </head>", (t) => {
  const f = setup(t, [release()]);
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(f.index, "utf8");
  const open = `<script id="${RELEASE_METADATA_SCRIPT_ID}" type="application/json">`;
  const start = html.indexOf(open);
  const end = html.indexOf("</script>", start);
  assert.ok(start >= 0 && end > start, "metadata script is present");
  const text = html.slice(start + open.length, end);
  const headClose = INDEX_HTML.indexOf("</head>");
  assert.equal(html, `${INDEX_HTML.slice(0, headClose)}${open}${text}</script>${INDEX_HTML.slice(headClose)}`);
  assert.deepEqual(JSON.parse(text), { schema: RELEASE_METADATA_SCHEMA, releases: [release()] });
  assert.equal(parseSupportReleaseMetadata(JSON.parse(text), BASE_URL)?.releases[0]?.fileName, "rete-linux.AppImage");
});

test("is idempotent and refuses conflicting previous metadata", (t) => {
  const f = setup(t, [release()]);
  assert.equal(run(f).status, 0);
  const published = readFileSync(f.index, "utf8");
  assert.equal(run(f).status, 0);
  assert.equal(readFileSync(f.index, "utf8"), published);

  writeFileSync(f.catalog, JSON.stringify({ schema: RELEASE_METADATA_SCHEMA, releases: [release({ version: "1.2.4" })] }));
  expectFailure(f, "conflicting metadata");
  assert.equal(readFileSync(f.index, "utf8"), published);
});

test("rejects a tampered signature and leaves support HTML untouched", (t) => {
  const f = setup(t, [release({ signature: corruptSignature() })]);
  assert.equal(sha256(readFileSync(f.artifact)), sha256(ARTIFACT_BYTES), "artifact hash still matches the catalog");
  expectFailure(f, "tampered signature");
  assert.equal(readFileSync(f.index, "utf8"), INDEX_HTML);
});

test("fails closed when the release public key is missing", (t) => {
  const unset = setup(t, [release()]);
  const unsetResult = run(unset, { keyFile: null });
  assert.notEqual(unsetResult.status, 0, "missing key env should be rejected");
  assert.equal(readFileSync(unset.index, "utf8"), INDEX_HTML);

  const absent = setup(t, [release()]);
  const absentResult = run(absent, { keyFile: join(absent.root, "absent-public-key.pem") });
  assert.notEqual(absentResult.status, 0, "absent key file should be rejected");
  assert.equal(readFileSync(absent.index, "utf8"), INDEX_HTML);
  assert.deepEqual(readdirSync(absent.support), ["index.html"]);
});

test("rejects invalid catalogs and missing support markup without changing output", (t) => {
  const cases: Array<{ name: string; releases: Record<string, unknown>[]; options?: { indexHtml?: string | null } }> = [
    { name: "non-customer role", releases: [release({ role: "agent" })] },
    { name: "duplicate environment", releases: [release(), release()] },
    {
      name: "tampered signature with matching artifact hash",
      releases: [release({ signature: corruptSignature() })],
    },
    {
      name: "signature from an untrusted key with matching artifact hash",
      releases: [release({ signature: signRelease(release(), UNTRUSTED_PRIVATE_KEY) })],
    },
    { name: "absolute URL", releases: [release({ url: `${BASE_URL}/downloads/rete-linux.AppImage` })] },
    { name: "dot segment", releases: [release({ url: "/downloads/./rete-linux.AppImage" })] },
    { name: "nested path", releases: [release({ url: "/downloads/nested/rete-linux.AppImage" })] },
    { name: "missing support page", releases: [release()], options: { indexHtml: null } },
    { name: "missing head close", releases: [release()], options: { indexHtml: "<html><body>Support</body></html>" } },
  ];
  for (const item of cases) {
    expectFailure(setup(t, item.releases, item.options), item.name);
  }
});

test("rejects missing, empty, mismatched, and symlinked artifacts or directories", (t) => {
  const cases: Array<[string, (f: Fixture) => void]> = [
    ["missing artifact", (f) => rmSync(f.artifact)],
    ["empty artifact", (f) => writeFileSync(f.artifact, Buffer.alloc(0))],
    ["hash mismatch", (f) => writeFileSync(f.artifact, Buffer.from("tampered bytes"))],
    [
      "symlinked artifact",
      (f) => {
        const real = join(f.root, "real.bin");
        writeFileSync(real, ARTIFACT_BYTES);
        rmSync(f.artifact);
        symlinkSync(real, f.artifact, "file");
      },
    ],
    [
      "symlinked downloads directory",
      (f) => {
        const real = join(f.root, "real-downloads");
        renameSync(f.downloads, real);
        symlinkSync(real, f.downloads, "dir");
      },
    ],
    [
      "symlinked support directory",
      (f) => {
        const real = join(f.root, "real-support");
        renameSync(f.support, real);
        symlinkSync(real, f.support, "dir");
      },
    ],
    [
      "symlinked dist directory",
      (f) => {
        const real = join(f.root, "real-dist");
        renameSync(f.dist, real);
        symlinkSync(real, f.dist, "dir");
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    const f = setup(t, [release()]);
    mutate(f);
    expectFailure(f, name);
  }
});
