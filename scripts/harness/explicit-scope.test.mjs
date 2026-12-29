import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, run } from "./checks.mjs";
import { LIST } from "./issues.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const first = "M9-01";
const second = "M9-02";
const third = "M9-03";
const doc = "docs/prd/M9-issues.md";
const frozen = "docs/prd/frozen.md#1";

function fresh(t) {
  const root = mkdtempSync(join(tmpdir(), "rete explicit scope "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.hooksPath", join(root, "no-hooks"));
  for (const file of ["parallel.mjs", "checks.mjs", "issues.mjs", "scopes.mjs"]) {
    const path = join(root, "scripts/harness", file);
    mkdirSync(dirname(path), { recursive: true });
    cpSync(join(here, file), path);
  }
  const scope = { 추정: ["src/"] };
  write(LIST, JSON.stringify({
    githubStates: { 9001: "CLOSED", 9002: "CLOSED" },
    issues: {
      [first]: { scope }, [second]: { scope }, [third]: { scope },
      "M9-04": { scope, blocked: { 문서: ["사용자 결정"] } },
      "M9-05": { scope, hard: { 문서: [first] } },
      "GH-9001": { github: 9001, title: "Pending", scope, partial: { 문서: [first] } },
      "GH-9002": { github: 9002, title: "Closed", scope },
    },
  }));
  const issue = (id) => `### ${id}. Fixture\n\n- 상태: 미착수\n- [ ] Fixture\n`;
  write(doc, `# Fixture\n\n${[first, second, third, "M9-04", "M9-05"].map(issue).join("\n")}`);
  write("docs/prd/frozen.md", "# Fixture\n\n## 1. Fixture (동결)\n");
  write(".gitignore", "/.lanes/\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "fixture");

  const cli = (code, ...args) => {
    const result = run(process.execPath, ["scripts/harness/parallel.mjs", ...args], root);
    const out = result.out + result.err;
    assert.equal(result.code, code, `${args.join(" ")}\n${out}`);
    return out;
  };
  const statePath = (id) => join(root, ".git", "rete-lanes", `${id}.json`);
  return {
    cli,
    state: (id) => JSON.parse(readFileSync(statePath(id), "utf8")),
    append: (id, path, content) => appendFileSync(join(root, ".lanes", id, path), content),
    writeLane: (id, path) => write(`.lanes/${id}/${path}`, "fixture\n"),
  };
}

test("explicit start avoids guessed collisions and reserves own sections", (t) => {
  const r = fresh(t);
  r.cli(0, "start", first);
  assert.deepEqual(r.state(first).scope, ["src/"]);
  assert.equal(r.state(first).explicitScope, undefined);
  assert.match(r.cli(1, "start", second), /M9-01와 겹침/);
  const out = r.cli(0, "start", second, "--explicit-scope");
  assert.match(out, /쓰기 범위: .*M9-issues\.md#M9-02.*issues\.json#M9-02/);
  assert.match(out, /--explicit-scope.*widen M9-02 <파일 경로>/);
  assert.doesNotMatch(out, /쓰기 범위: .*src\//);
  assert.deepEqual(r.state(second).scope, []);
  assert.equal(r.state(second).explicitScope, true);
  assert.match(r.cli(1, "start", second, "--explicit-scope"), /이미 누가 맡음/);
  assert.match(r.cli(1, "widen", second, "src/file.txt"), /M9-01가 쓰는 중/);
  assert.match(r.cli(1, "widen", first, `${doc}#${second}`), /M9-02가 쓰는 중/);
  r.cli(0, "widen", first, `${doc}#${third}`);
  assert.match(r.cli(1, "start", third, "--explicit-scope"), /M9-01와 겹침/);
  r.writeLane(second, `docs/prd/${second}-result.md`);
  r.cli(0, "scope", second);
  r.append(second, doc, "Peer section edit\n");
  assert.match(r.cli(1, "scope", second), /M9-issues\.md#M9-05/);
});

test("explicit lanes widen disjoint files and reject unwidened changes", (t) => {
  const r = fresh(t);
  r.cli(0, "start", first, "--explicit-scope");
  r.cli(0, "start", second, "--explicit-scope");
  const one = "src/one.txt";
  const two = "src/two.txt";
  r.writeLane(first, one);
  assert.match(r.cli(1, "scope", first), /src\/one\.txt/);
  r.cli(0, "widen", first, one);
  r.cli(0, "widen", second, two);
  r.writeLane(second, two);
  assert.match(r.cli(1, "widen", second, one), /M9-01가 쓰는 중/);
  assert.match(r.cli(1, "start", third), /M9-01와 겹침/);
  r.cli(0, "scope", first);
  r.cli(0, "scope", second);
  assert.match(r.cli(0, "resume", first), /--explicit-scope/);
  assert.deepEqual(r.state(first).scope, [one]);
});

test("explicit start preserves protected paths and issue gates", (t) => {
  const r = fresh(t);
  for (const args of [["status"], ["widen", first, "src/file.txt"], ["merge-batch", first, second]]) {
    assert.match(r.cli(1, ...args, "--explicit-scope"), /start에서만/);
  }
  assert.match(r.cli(1, "start", first, "src/file.txt", "--explicit-scope"), /사용법/);
  assert.match(r.cli(1, "start", "M9-04", "--explicit-scope"), /사용자가 먼저 정해야 함/);
  assert.match(r.cli(1, "start", "M9-05", "--explicit-scope"), /선행이 아직 끝나지 않음/);
  assert.match(r.cli(1, "start", "GH-9001", "--explicit-scope"), /GitHub 종료 상태이며 선행 완료 대기 중.*M9-01/);
  assert.match(r.cli(1, "start", "GH-9002", "--explicit-scope"), /이미 끝난 이슈/);
  r.cli(0, "start", first, "--explicit-scope");
  assert.match(r.cli(1, "widen", first, frozen), /동결된 절이라 사용자 승인이 필요함/);
  assert.deepEqual(r.state(first).scope, []);
});
