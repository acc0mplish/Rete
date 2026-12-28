import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { canonical, collect, lacks, LANE_ID, LIST, parse, problems } from "./issues.mjs";
import { pullStates, syncGithub } from "./sync-github.mjs";

const DOC = "docs/prd/M9-issues.md";
const MAP = "docs/prd/M9-issue-map.md";
const docs = {
  [DOC]: "### M9-01. Legacy\n\n- 의존: 없음. 크기: M\n- [x] Legacy acceptance\n",
  [MAP]: "| ID | 제목 | 상태 | GitHub |\n| --- | --- | --- | --- |\n| M9-01 | Legacy | 완료 | #6 |\n",
};
const scope = { 추정: ["scripts/harness/"] };
const catalog = {
  about: "Preserve catalog",
  issues: {
    "CMP-01": { github: 60, title: "Comparison", scope, parts: { a: { title: "Local part", scope } } },
    "CMP-44": { github: 99, title: "Follow-up", scope, hard: { 추정: ["GH-60"] } },
    "GH-145": { github: 145, title: "Generic", scope, parts: { a: { title: "Generic part", scope } } },
    "M9-01": { scope },
  },
};
const fixture = (list) => collect(Object.keys(docs), (path) => path === LIST ? JSON.stringify(list) : docs[path]);

test("CMP bounds, registered generic GH IDs, parts, and normalized dependencies", () => {
  for (const id of ["cmp-01A", "CMP-44", "#145", "GH-145a"]) assert.ok(LANE_ID.test(canonical(id)), id);
  for (const id of ["CMP-00", "CMP-45", "GH-0"]) assert.ok(!LANE_ID.test(id), id);
  const data = fixture({ ...catalog, githubStates: { 60: "CLOSED", 99: "OPEN", 145: "OPEN", 404: "CLOSED" } });
  assert.deepEqual(problems(data), []);
  assert.deepEqual(data.issues.get("CMP-44").hard, ["CMP-01"]);
  assert.deepEqual(lacks(data.issues, data.issues.get("CMP-44")), []);
  for (const id of ["CMP-01", "CMP-01a"]) assert.equal(data.issues.get(id).done, true);
  for (const id of ["CMP-44", "GH-145", "GH-145a"]) assert.equal(data.issues.get(id).done, false);
  assert.equal(data.issues.has("GH-404"), false);
  const generic = collect([], () => JSON.stringify({
    issues: { "GH-145": catalog.issues["GH-145"] }, githubStates: { 145: "CLOSED" },
  }));
  assert.equal(generic.issues.get("GH-145a").done, true);
});

test("snapshot overrides legacy completion when present and preserves local behavior otherwise", () => {
  const local = fixture(catalog).issues;
  assert.equal(local.get("M9-01").done, true);
  assert.equal(local.get("CMP-01a").awaitingGithubState, true);
  assert.match(local.get("CMP-01a").blocked, /githubStates/);
  const { issues } = fixture({ ...catalog, githubStates: { 6: "OPEN" } });
  assert.equal(issues.get("M9-01").done, false);
});

test("unknown catalog IDs and dependencies cannot become assignable", () => {
  const list = structuredClone(catalog);
  list.githubStates = { 60: "OPEN", 99: "OPEN", 145: "OPEN" };
  list.issues["CMP-44"].soft = { 추정: ["GH-404"] };
  list.issues["CMP-02"] = { title: "No mapping", scope };
  const data = fixture(list);
  assert.equal(data.issues.has("CMP-02"), false);
  assert.match(data.issues.get("CMP-44").blocked, /GH-404/);
  assert.match(problems(data).join("\n"), /CMP-02/);
  assert.throws(() => fixture({ ...catalog, githubStates: { 60: "closed" } }), /githubStates/);
  list.issues["CMP-02"].github = 60;
  assert.throws(() => fixture(list), /매핑 충돌/);
});

test("pull validates replies, reads each parent number once, and sorts deterministically", () => {
  const { issues } = fixture(catalog);
  const seen = [];
  assert.deepEqual(pullStates(issues, (number) => {
    seen.push(number);
    return { number, state: number === 60 ? "CLOSED" : "OPEN" };
  }), { 6: "OPEN", 60: "CLOSED", 99: "OPEN", 145: "OPEN" });
  assert.deepEqual(seen, [6, 60, 99, 145]);
  assert.throws(() => pullStates(issues, (number) => ({ number: number + 1, state: "OPEN" })), /응답 오류/);
});

test("sync preserves catalog and mode, rejects partial results and intervening edits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rete-sync-github-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  const path = join(root, LIST);
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(join(root, "docs/prd"), { recursive: true });
  const original = JSON.stringify(catalog);
  writeFileSync(path, original);
  chmodSync(path, 0o640);
  for (const [doc, content] of Object.entries(docs)) writeFileSync(join(root, doc), content);
  const read = (number) => ({ number, state: "OPEN" });
  assert.throws(() => syncGithub(root, (number) => number < 99 ? read(number) : null), /응답 오류/);
  assert.equal(readFileSync(path, "utf8"), original);
  const edited = JSON.stringify({ ...catalog, about: "Concurrent edit" });
  assert.throws(() => syncGithub(root, (number) => {
    if (number === 145) writeFileSync(path, edited);
    return read(number);
  }), /카탈로그가 변경됨/);
  assert.equal(readFileSync(path, "utf8"), edited);
  assert.equal(syncGithub(root, read), 4);
  const output = readFileSync(path, "utf8");
  assert.deepEqual(JSON.parse(output), {
    ...catalog, about: "Concurrent edit", githubStates: { 6: "OPEN", 60: "OPEN", 99: "OPEN", 145: "OPEN" },
  });
  assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(syncGithub(root, read), 4);
  assert.equal(readFileSync(path, "utf8"), output);
  assert.deepEqual(readdirSync(dirname(path)), ["issues.json"]);
});

test("closed catalog parents with unfinished hard or partial predecessors stay closed but block dependents", (t) => {
  const list = structuredClone(catalog);
  list.githubStates = { 60: "OPEN", 99: "CLOSED", 145: "CLOSED" };
  list.issues["GH-145"].partial = { 추정: ["CMP-01"] };
  list.issues["GH-145"].soft = { 추정: ["M9-01"] };
  list.issues["M9-01"].hard = { 추정: ["CMP-01"] };
  list.issues["GH-146"] = { github: 146, title: "Dependent", scope, hard: { 추정: ["CMP-44", "GH-145a"] } };
  list.githubStates[146] = "OPEN";
  const mappedDocs = { ...docs, [DOC]: docs[DOC].replace("[x]", "[ ]") };
  const data = collect(Object.keys(mappedDocs), (path) => path === LIST ? JSON.stringify(list) : mappedDocs[path]);
  const { issues } = data;
  for (const id of ["CMP-44", "GH-145", "GH-145a"]) {
    assert.equal(issues.get(id).githubState, "CLOSED", id);
    assert.equal(issues.get(id).done, false, id);
    assert.equal(issues.get(id).closedPending, true, id);
    assert.ok(lacks(issues, issues.get(id)).includes("CMP-01"), id);
  }
  assert.equal(issues.get("M9-01").done, true);
  assert.deepEqual(lacks(issues, issues.get("GH-146")), ["CMP-44", "GH-145a"]);
  assert.deepEqual(problems(data), []);

  const root = mkdtempSync(join(tmpdir(), "rete-closed-pending-"));
  t.after(() => rmSync(root, { recursive: true }));
  const cli = join(root, "scripts/harness/issues.mjs");
  mkdirSync(dirname(cli), { recursive: true });
  mkdirSync(join(root, "docs/prd"), { recursive: true });
  copyFileSync(new URL("./issues.mjs", import.meta.url), cli);
  writeFileSync(join(root, LIST), JSON.stringify(list));
  for (const [path, body] of Object.entries(mappedDocs)) writeFileSync(join(root, path), body);
  const status = execFileSync(process.execPath, [cli, "status"], { encoding: "utf8" });
  assert.match(status, /^열린 이슈와 조각 3$/m);
  const ready = status.match(/^착수 가능:\n((?: {2}[^\n]+\n)*)/m)?.[1];
  assert.ok(ready?.includes("CMP-01a"), status);
  assert.doesNotMatch(ready, /CMP-44|GH-145|GH-146/);
  const show = execFileSync(process.execPath, [cli, "show", "GH-145a"], { encoding: "utf8" });
  assert.match(show, /^선행: .*CMP-01 미완/m);

  issues.get("CMP-44").done = true;
  issues.get("GH-145").done = true;
  assert.deepEqual(problems(data).sort(), [
    "CMP-44: 완료로 표시됐지만 선행 CMP-01가 미완",
    "GH-145: 완료로 표시됐지만 선행 CMP-01가 미완",
    "GH-145: 완료로 표시됐지만 선행 GH-145a가 미완",
  ]);
});

test("closed chains settle in reverse declaration order after hard and partial predecessors finish", () => {
  const list = {
    githubStates: { 146: "CLOSED", 145: "CLOSED", 60: "CLOSED", 61: "OPEN", 62: "OPEN" },
    issues: {
      "GH-146": { github: 146, title: "Tail", scope, hard: { 추정: ["GH-145b"] } },
      "GH-145": {
        github: 145, title: "Split", scope,
        hard: { 추정: ["CMP-01"] }, partial: { 추정: ["CMP-02"] }, soft: { 추정: ["CMP-03"] },
        parts: { b: { title: "Second", scope, after: ["a"] }, a: { title: "First", scope, done: true } },
      },
      "CMP-01": { github: 60, title: "Middle", scope, hard: { 추정: ["CMP-02"] } },
      "CMP-02": { github: 61, title: "Predecessor", scope },
      "CMP-03": { github: 62, title: "Coordination", scope },
      "M9-01": { scope },
    },
  };
  const expected = {
    "GH-146": ["GH-145b"],
    "GH-145": ["CMP-01", "CMP-02", "GH-145a", "GH-145b"],
    "GH-145b": ["CMP-01", "CMP-02", "GH-145a"],
    "GH-145a": ["CMP-01", "CMP-02"],
    "CMP-01": ["CMP-02"],
  };
  const pending = fixture(list);
  assert.deepEqual(problems(pending), []);
  for (const [id, dependencies] of Object.entries(expected)) {
    const issue = pending.issues.get(id);
    assert.equal(issue.done, false, id);
    assert.equal(issue.closedPending, true, id);
    assert.deepEqual([...issue.pendingDependencies].sort(), dependencies.sort(), id);
  }

  list.githubStates[61] = "CLOSED";
  const settled = fixture(list);
  assert.deepEqual(problems(settled), []);
  for (const id of Object.keys(expected)) {
    assert.equal(settled.issues.get(id).done, true, id);
    assert.notEqual(settled.issues.get(id).closedPending, true, id);
  }
  assert.equal(settled.issues.get("CMP-03").done, false);

  list.githubStates[145] = "OPEN";
  const reopened = fixture(list);
  assert.deepEqual(problems(reopened), []);
  for (const id of ["GH-145", "GH-145b"]) {
    assert.equal(reopened.issues.get(id).done, false, id);
    assert.notEqual(reopened.issues.get(id).closedPending, true, id);
  }
  assert.equal(reopened.issues.get("GH-145a").done, true);
  assert.equal(reopened.issues.get("GH-146").closedPending, true);
});

test("closed pending does not hide missing dependencies or cycles", () => {
  const list = structuredClone(catalog);
  list.githubStates = { 60: "CLOSED", 99: "CLOSED", 145: "CLOSED" };
  list.issues["CMP-01"].partial = { 추정: ["CMP-44"] };
  list.issues["GH-145"].hard = { 추정: ["GH-404"] };
  list.issues["GH-145"].parts.a.after = ["b"];
  const data = fixture(list);
  for (const id of ["CMP-01", "CMP-44", "GH-145", "GH-145a"]) {
    assert.equal(data.issues.get(id).done, false, id);
  }
  const errors = problems(data).join("\n");
  assert.match(errors, /순환 의존: .*CMP-01.*CMP-44.*CMP-01/);
  assert.match(errors, /GH-145: 없는 이슈 GH-404에 의존/);
  assert.match(errors, /GH-145: 없는 조각 b 뒤로 적힘/);
});

test("optional CMP brief preserves snapshot authority and checks only direct links", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rete-cmp-"));
  t.after(() => rmSync(root, { recursive: true }));
  const list = structuredClone(catalog);
  list.githubStates = { 60: "CLOSED", 99: "OPEN", 145: "OPEN" };
  list.issues["CMP-44"].partial = { 문서: ["CMP-02"] };
  list.issues["CMP-02"] = { github: 61, title: "Partial", scope };
  mkdirSync(dirname(join(root, LIST)), { recursive: true });
  writeFileSync(join(root, LIST), JSON.stringify(list));
  mkdirSync(join(root, "docs/prd"), { recursive: true });
  for (const [path, body] of Object.entries(docs)) writeFileSync(join(root, path), body);
  assert.deepEqual(problems(parse(root)), []);
  const path = join(root, "docs/prd/remote-features/CMP-44.md");
  mkdirSync(dirname(path));
  const body = "# Brief\n선행 항목 · [CMP-01](CMP-01.md)\n[Other](CMP-02.md)\n- [x] Ready";
  writeFileSync(path, body);
  const data = parse(root);
  const it = data.issues.get("CMP-44");
  assert.equal(it.body, body);
  assert.deepEqual([it.doc, it.met, it.total, it.said, it.done], [null, 1, 1, false, false]);
  assert.deepEqual(problems(data), []);
  writeFileSync(path, body.replace("CMP-01.md", "CMP-02.md"));
  const errors = problems(parse(root)).join("\n");
  assert.match(errors, /CMP-44: .*CMP-01/);
  assert.match(errors, /CMP-44: .*CMP-02/);
});
