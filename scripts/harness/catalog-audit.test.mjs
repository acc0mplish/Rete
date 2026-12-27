import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auditCatalog } from "./catalog-audit.mjs";
import { LIST } from "./issues.mjs";

const cli = fileURLToPath(new URL("./catalog-audit.mjs", import.meta.url));
const snapshot = "open.json";
const marker = "synthetic-private-title";
const row = (number) => ({
  number,
  title: `${marker}-${number}`,
  url: `https://example.invalid/issues/${number}`,
  updatedAt: "2026-01-01T00:00:00Z",
  labels: [],
});
const scope = { 추정: ["scripts/harness/"] };
const catalog = {
  issues: {
    "GH-25": { github: 25, title: "Catalog parent", scope, parts: { a: { title: "Local part", scope } } },
    "GH-100": { github: 100, title: "Closed locally", scope },
    "GH-8": { github: 8, title: "State missing", scope },
    "GH-121": { github: 121, title: "Absent remotely", scope },
  },
  outside: { "M9-01": "Document-only mapping" },
  githubStates: { 6: "OPEN", 25: "OPEN", 100: "CLOSED", 121: "OPEN", 7: "OPEN", 5: "CLOSED" },
};
const rows = [102, 100, 25, 6, 8, 11].map(row);
const differences = { missing: [11, 102], stale: [7, 121], untracked: [8, 100] };

function fixture(t, list = catalog) {
  const root = mkdtempSync(join(tmpdir(), "rete-catalog-audit-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  const files = {
    [LIST]: JSON.stringify(list),
    "docs/prd/M9-issues.md": "### M9-01. Outside\n\n### M9-02. Second reference\n",
    "docs/prd/M9-issue-map.md": [
      "| ID | 제목 | 상태 | GitHub |",
      "| --- | --- | --- | --- |",
      "| M9-01 | Outside | 완료 | #6 |",
      "| M9-02 | Second reference | 미완료 | #6 |",
    ].join("\n"),
  };
  for (const [relative, contents] of Object.entries(files)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return root;
}

function tree(path) {
  const info = lstatSync(path);
  assert.ok(info.isDirectory() || info.isFile(), path);
  return {
    mode: info.mode,
    modified: info.mtimeMs,
    contents: info.isDirectory()
      ? readdirSync(path).sort().map((name) => [name, tree(join(path, name))])
      : readFileSync(path),
  };
}

function runCli(root, input, status, entry = cli) {
  writeFileSync(join(root, snapshot), input);
  const before = tree(root);
  const result = spawnSync(process.execPath, [entry, snapshot], { cwd: root, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, status, result.stderr);
  assert.deepEqual(tree(root), before);
  return result;
}

test("audit sorts numeric differences and includes document-only outside mappings and unmapped OPEN states", (t) => {
  const root = fixture(t);
  const before = tree(root);
  assert.deepEqual(auditCatalog(root, rows), differences);
  assert.deepEqual(auditCatalog(root, [...rows].reverse()), differences);
  assert.deepEqual(auditCatalog(root, [row(25)]), {
    missing: [], stale: [6, 7, 121], untracked: [],
  });
  assert.deepEqual(tree(root), before);
});

test("duplicate document mappings without local state yield one untracked number", (t) => {
  const root = fixture(t, { ...catalog, githubStates: {} });
  assert.deepEqual(auditCatalog(root, [row(6)]), { missing: [], stale: [], untracked: [6] });
});

test("CLI uses the fixture cwd and returns JSON with exit codes for drift and agreement", (t) => {
  const root = fixture(t);
  const drift = runCli(root, JSON.stringify(rows), 1);
  assert.deepEqual(JSON.parse(drift.stdout), differences);

  const matching = fixture(t, { ...catalog, githubStates: { 6: "OPEN", 25: "OPEN", 100: "CLOSED" } });
  const agree = runCli(matching, JSON.stringify([25, 6].map(row)), 0);
  assert.deepEqual(JSON.parse(agree.stdout), { missing: [], stale: [], untracked: [] });
});

for (const type of ["file", "dir"]) {
  test(`CLI validates snapshots through a ${type} symlink`, (t) => {
    const root = fixture(t, { ...catalog, githubStates: { 25: "OPEN" } });
    const links = mkdtempSync(join(tmpdir(), "rete-catalog-links-"));
    t.after(() => rmSync(links, { recursive: true }));
    const link = join(links, type === "file" ? "audit.mjs" : "harness");
    try {
      symlinkSync(type === "file" ? cli : dirname(cli), link, type);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) {
        return t.skip(`Symlink creation unavailable (${error.code})`);
      }
      throw error;
    }
    const entry = type === "file" ? link : join(link, "catalog-audit.mjs");
    const invalid = runCli(root, "[]", 2, entry);
    assert.equal(invalid.stdout, "");
    const valid = runCli(root, JSON.stringify([row(25)]), 0, entry);
    assert.deepEqual(JSON.parse(valid.stdout), { missing: [], stale: [], untracked: [] });
  });
}

const invalidSnapshots = [
  ["non-array", { message: marker }],
  ["empty array", []],
  ["null row", [null]],
  ["duplicate numbers", [row(25), { ...row(25), title: `${marker}-duplicate` }]],
  ["missing number", [{ title: marker }]],
  ["string number", [row("25")]],
  ["zero number", [row(0)]],
  ["negative number", [row(-1)]],
  ["fractional number", [row(1.5)]],
  ["unsafe number", [row(Number.MAX_SAFE_INTEGER + 1)]],
  ["missing title", [{ number: 25 }]],
  ["non-string title", [{ ...row(25), title: { text: marker } }]],
  ["blank title", [{ ...row(25), title: " \t" }]],
  ["saturated snapshot", Array.from({ length: 1000 }, (_, index) => row(index + 1))],
];

test("export rejects invalid snapshots without changing fixture files", (t) => {
  const root = fixture(t);
  const before = tree(root);
  for (const [name, input] of invalidSnapshots) {
    assert.throws(() => auditCatalog(root, input), undefined, name);
  }
  assert.deepEqual(tree(root), before);
});

test("CLI rejects invalid snapshots without echoing raw data or changing files", (t) => {
  const root = fixture(t);
  const inputs = [...invalidSnapshots.map(([, input]) => JSON.stringify(input)), `{"${marker}":`];
  for (const input of inputs) {
    const { stdout, stderr } = runCli(root, input, 2);
    const output = stdout + stderr;
    assert.ok(!output.includes(marker));
    assert.ok(!output.includes(input));
  }
});
