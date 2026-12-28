import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { checkBundles } from "./preview/check_bundles.ts";

const entry = "assets/index-fixture.js";
const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'">`;

function html(mount: string, src: string, head = ""): string {
  return `<!doctype html><html><head>${head}
    <script type="module" crossorigin src="${src}"></script>
    </head><body><div id="${mount}"></div></body></html>`;
}

function createBundles(t: TestContext): [string, string, string] {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "rete-bundle-files-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const preview = join(directory, "preview");
  const consoleRoot = join(directory, "console");
  const personal = join(directory, "personal");
  for (const root of [preview, consoleRoot, personal]) {
    mkdirSync(root);
    mkdirSync(join(root, "assets"));
  }

  writeFileSync(join(preview, "index.html"), html("rete-management-preview", `./${entry}`, csp));
  writeFileSync(join(preview, entry), 'const fixture = ["시험 데이터", "서울 운영센터", "rete-ms-scenarios"];');
  writeFileSync(join(consoleRoot, "index.html"), html("rete-management", `/${entry}`));
  writeFileSync(join(consoleRoot, entry), 'const routes = ["/api/management", "/auth/login", "/auth/logout"];');
  writeFileSync(join(personal, "index.html"), html("root", `./${entry}`));
  writeFileSync(join(personal, entry), 'const trust = "/api/management/trust";');
  return [preview, consoleRoot, personal];
}

test("accepts three isolated Vite outputs in preview, console, personal order", (t) => {
  const roots = createBundles(t);
  writeFileSync(join(roots[2], "assets/chunk.mjs"), "export const fixture = true;");
  checkBundles(roots);
});

test("rejects missing, extra, duplicate and reordered output roots", (t) => {
  const [preview, consoleRoot, personal] = createBundles(t);
  assert.throws(() => checkBundles([preview, consoleRoot]));
  assert.throws(() => checkBundles([preview, consoleRoot, personal, personal]));
  assert.throws(() => checkBundles([preview, consoleRoot, consoleRoot]));
  assert.throws(() => checkBundles([consoleRoot, preview, personal]));
  assert.throws(() => checkBundles([join(preview, "missing"), consoleRoot, personal]));
});

test("rejects an empty output directory and a missing index", (t) => {
  const [preview, consoleRoot, personal] = createBundles(t);
  const empty = join(preview, "../empty");
  mkdirSync(empty);
  assert.throws(() => checkBundles([empty, consoleRoot, personal]));

  rmSync(join(preview, "index.html"));
  assert.throws(() => checkBundles([preview, consoleRoot, personal]));
});

test("rejects missing, empty and ambiguous module entries", (t) => {
  const roots = createBundles(t);
  const [preview] = roots;
  const index = join(preview, "index.html");
  writeFileSync(index, html("rete-management-preview", "./assets/missing.js", csp));
  assert.throws(() => checkBundles(roots));

  writeFileSync(index, html("rete-management-preview", `./${entry}`, csp));
  writeFileSync(join(preview, "assets/second.js"), "export const fixture = true;");
  const second = '<script type="module" crossorigin src="./assets/second.js"></script>';
  writeFileSync(index, html("rete-management-preview", `./${entry}`, csp + second));
  assert.throws(() => checkBundles(roots));

  writeFileSync(index, html("rete-management-preview", `./${entry}`, csp));
  writeFileSync(join(preview, entry), " \n");
  assert.throws(() => checkBundles(roots));
});

test("rejects a second encoded external module after a normal Vite entry", (t) => {
  const roots = createBundles(t);
  const normal = html("root", `./${entry}`);
  const second = '<script type="mod&#117;le" src="https://example.invalid/second.js"></script>';
  writeFileSync(join(roots[2], "index.html"), normal.replace("</head>", second + "</head>"));
  assert.throws(() => checkBundles(roots), /Unexpected character reference/);
});

test("rejects encoded script attributes, document bases and extra external scripts", (t) => {
  const roots = createBundles(t);
  const index = join(roots[2], "index.html");
  for (const extra of [
    '<script data-value="&amp;"></script>',
    '<base href="&#47;assets/">',
    '<base href="/">',
    '<script src="./assets/extra.js"></script>',
    '<script type="text/javascript" src="https://example.invalid/extra.js"></script>',
  ]) {
    writeFileSync(index, html("root", `./${entry}`, extra));
    assert.throws(() => checkBundles(roots), extra);
  }
});

test("rejects external URLs and entry paths that escape the output root", (t) => {
  const roots = createBundles(t);
  const [preview] = roots;
  const index = join(preview, "index.html");
  const outside = "outside.js";
  writeFileSync(join(preview, "..", outside), 'const fixture = ["시험 데이터", "서울 운영센터", "rete-ms-scenarios"];');
  for (const src of ["https://example.invalid/index.js", "//example.invalid/index.js", `../${outside}`]) {
    writeFileSync(index, html("rete-management-preview", src, csp));
    assert.throws(() => checkBundles(roots), src);
  }
});

test("rejects symlink roots, asset directories and entry files", (t) => {
  const roots = createBundles(t);
  const [preview, consoleRoot, personal] = roots;
  const linkedRoot = join(preview, "../linked-preview");
  symlinkSync(preview, linkedRoot, "dir");
  assert.throws(() => checkBundles([linkedRoot, consoleRoot, personal]));

  const linkedAssets = join(preview, "linked-assets");
  symlinkSync(join(preview, "assets"), linkedAssets, "dir");
  const index = join(preview, "index.html");
  writeFileSync(index, html("rete-management-preview", "./linked-assets/index-fixture.js", csp));
  assert.throws(() => checkBundles(roots));
  rmSync(linkedAssets);

  const linkedEntry = join(preview, "assets/linked.js");
  symlinkSync(join(preview, entry), linkedEntry, "file");
  writeFileSync(index, html("rete-management-preview", "./assets/linked.js", csp));
  assert.throws(() => checkBundles(roots));
});

for (const [position, mount, prefix, head] of [
  [0, "rete-management-preview", "./", csp],
  [1, "rete-management", "/", ""],
  [2, "root", "./", ""],
] as const) {
  test(`requires ${mount} JS markers in the referenced entry even when the original module remains`, (t) => {
    const roots = createBundles(t);
    const root = roots[position];
    const replacement = "assets/index-replacement.js";
    writeFileSync(join(root, replacement), "export const fixture = true;");
    writeFileSync(join(root, "index.html"), html(mount, prefix + replacement, head));
    assert.throws(() => checkBundles(roots));
  });
}

test("rejects contamination in both unreferenced JS and MJS chunks", (t) => {
  const roots = createBundles(t);
  const [, consoleRoot, personal] = roots;
  const consoleChunk = join(consoleRoot, "assets/preview-chunk.js");
  writeFileSync(consoleChunk, 'const site = "서울 운영센터";');
  assert.throws(() => checkBundles(roots));
  rmSync(consoleChunk);

  writeFileSync(join(personal, "assets/console-chunk.mjs"), 'const logout = "/auth/logout";');
  assert.throws(() => checkBundles(roots));
});

test("rejects preview contamination in secondary product HTML", (t) => {
  const roots = createBundles(t);
  writeFileSync(join(roots[1], "secondary.html"), "<!doctype html><p>시험 데이터</p>");
  assert.throws(() => checkBundles(roots));
});

test("CLI accepts valid roots and fails without exposing paths, contents or URLs", (t) => {
  const roots = createBundles(t);
  const cli = fileURLToPath(new URL("./preview/check_bundles.ts", import.meta.url));
  const run = (args: readonly string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    });

  const success = run(roots);
  assert.ifError(success.error);
  assert.equal(success.status, 0, success.stderr);

  const [preview, consoleRoot, personal] = roots;
  const url = "https://private-fixture.invalid/sensitive-entry.js";
  const content = "private-fixture-content";
  const index = join(preview, "index.html");
  writeFileSync(index, html("rete-management-preview", url, csp + `<!-- ${content} -->`));
  for (const args of [roots, [preview, consoleRoot], [preview, consoleRoot, join(personal, "missing")]]) {
    const result = run(args);
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.ok(result.status !== null && result.status > 0);
    const output = result.stdout + result.stderr;
    for (const secret of [...roots, cli, "index.html", "sensitive-entry.js", url, content]) {
      assert.ok(!output.includes(secret), "CLI output exposed fixture details");
    }
  }
});
