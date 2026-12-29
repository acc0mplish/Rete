// parallel.mjs를 실제 프로세스 여러 개로 동시에 돌려 본다: node --test scripts/harness/parallel.test.mjs
// 현재 HEAD에 작업 중인 하네스를 얹은 임시 저장소를 쓴다. cargo는 호출만 흉내 내는 대역이라 앱 코드는 빌드하지 않는다.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, test as each } from "node:test";
import { fileURLToPath } from "node:url";
import { python, repoRoot, run } from "./checks.mjs";
import { parse } from "./issues.mjs";
import { mayTouch, sections, violations } from "./scopes.mjs";
import { writeIssues } from "./fixture.mjs";

const reviewers = ["adversarial-review-fix-1", "adversarial-review-fix-2"];
const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "rete lanes "));
const skip = process.platform === "win32" && "대역 cargo가 셸 스크립트라 Windows에서는 건너뜀";
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (dir, ...args) => {
  const r = run("git", args, dir);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
};
const bin = join(tmp, "bin");
mkdirSync(bin);
const batchEdits = [
  { id: "M9-01", file: "server/src/batch_first.rs", source: "pub const BATCH_FIRST: u8 = 1;" },
  { id: "M9-E04", file: "server/src/batch_second.rs", source: "pub const BATCH_SECOND: u8 = 2;" },
];
const batchCargo = `if [ "$1" = test ] && [ -n "$CARGO_FAKE_BATCH" ]; then
  root="$(git rev-parse --show-toplevel)" || exit 1
  tree=partial
  if [ -f "$root/${batchEdits[0].file}" ] && [ -f "$root/${batchEdits[1].file}" ] &&
     grep -Fxq '${batchEdits[0].source}' "$root/${batchEdits[0].file}" &&
     grep -Fxq '${batchEdits[1].source}' "$root/${batchEdits[1].file}"; then
    tree=combined
  fi
  echo "$tree $*" >> "$CARGO_FAKE_LOG.batch"
  if [ "$tree" = combined ] && [ "$2" = --workspace ] && [ "$CARGO_FAKE_BATCH" = fail ]; then
    echo "test result: FAILED. 0 passed; 1 failed"
    exit 1
  fi
fi
`;
// CARGO_FAKE_SLEEP이 있으면 그동안 멈춰 있고, 저장소에 BROKEN 파일이 있으면 실패한다. cargo run은 CI 검사가 읽는 표를 그대로 돌려준다.
writeFileSync(join(bin, "cargo"), '#!/bin/sh\nif [ "$1" = run ]; then exec cat client/src/modules/pilot-targets.json; fi\n' + batchCargo +
  'echo started >> "$CARGO_FAKE_LOG"\nsleep "${CARGO_FAKE_SLEEP:-0}"\nd="$(git rev-parse --show-toplevel)/crates/rete-module"\nif test -e "$d/OFFLINE"; then echo "error: failed to download x" >&2; exit 101; fi\necho "test result: ok. $(test -e "$d/EMPTY" && echo 0 || echo 3) passed; 0 failed"\ntest ! -e "$d/BROKEN"\n');
chmodSync(join(bin, "cargo"), 0o755);

let n = 0;
/** 새 저장소를 만든다. 시험끼리 상태를 나누지 않는다. */
function fresh() {
  const root = join(tmp, `repo ${++n}`);
  const r = run("git", ["clone", "-q", "--no-tags", repoRoot(here), root], tmp);
  assert.equal(r.code, 0, r.err);
  git(root, "checkout", "-q", "-B", "main");
  const integrationRef = "refs/heads/lanes/integration";
  // clone은 원본의 detached HEAD와 일치하는 통합 브랜치를 로컬에 만들 수 있다.
  const inherited = run("git", ["rev-parse", "--verify", "--quiet", integrationRef], root);
  if (inherited.code === 0) {
    git(root, "update-ref", "--no-deref", "-d", integrationRef, inherited.out.trim());
  } else {
    assert.equal(inherited.code, 1, inherited.err);
  }
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"]]) git(root, "config", k, v);
  cpSync(here, join(root, "scripts/harness"), { recursive: true });
  writeIssues(root);
  appendFileSync(join(root, ".gitignore"), "/.lanes/\n");
  // 이 임시 저장소에서는 통합 절차만 시험한다. 실제 CI/패키징 시험을
  // 대역 cargo로 다시 돌리지 않고 docs/prd/tests의 Python 검증은 유지한다.
  git(root, "rm", "-q", "--", "scripts/ci/test_*.py", "scripts/ci/m0_gate_report.py",
    "scripts/test_string_guard.py", "crates/rete-module/scripts/test_*.py");
  git(root, "add", "-A");
  assert.equal(python(root, ["docs/prd/gen_inventory.py"]).code, 0);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "snapshot");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.ok(!git(root, "for-each-ref", "--format=%(refname)", integrationRef).split("\n").includes(integrationRef),
    `fresh clone must start without ${integrationRef}`);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CARGO_FAKE_LOG: join(tmp, `cargo ${n}.log`), CARGO_FAKE_BATCH: "", HARNESS_SELF_TEST: "1", ANDROID_HOME: "", ANDROID_SDK_ROOT: "" };
  const cli = (args, extra = {}) => {
    const p = spawn(process.execPath, [join(root, "scripts/harness/parallel.mjs"), ...args], { cwd: root, env: { ...env, ...extra } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const done = new Promise((ok) => p.on("close", (code) => ok({ code, out })));
    return Object.assign(done, { proc: p });
  };
  const good = async (...args) => {
    const r2 = await cli(args);
    assert.equal(r2.code, 0, `${args.join(" ")}\n${r2.out}`);
    return r2.out;
  };
  const bad = async (pattern, ...args) => {
    const r2 = await cli(args);
    assert.equal(r2.code, 1, `${args.join(" ")}\n${r2.out}`);
    assert.match(r2.out, pattern);
  };
  const lane = (id) => join(root, ".lanes", id);
  const add = (id, file, text) => {
    mkdirSync(dirname(join(lane(id), file)), { recursive: true });
    appendFileSync(join(lane(id), file), text);
  };
  const commit = (id, msg = "work") => {
    git(lane(id), "add", "-A");
    assert.equal(python(lane(id), ["docs/prd/gen_inventory.py"]).code, 0);
    git(lane(id), "add", "-A");
    git(lane(id), "commit", "-qm", msg);
  };
  const swap = (id, file, from, to) => {
    const p = join(lane(id), file);
    const s = readFileSync(p, "utf8");
    assert.ok(s.includes(from), `${file}에 '${from}'이 없음`);
    writeFileSync(p, s.replace(from, () => to));
  };
  const reviewArgs = (id, reviewer, evidence, sha = git(lane(id), "rev-parse", "HEAD")) =>
    ["review", id, "--sha", sha, "--reviewer", reviewer, "--verdict", "PASS", "--evidence", evidence];
  const report = (id, reviewer, overrides = {}, evidence = `.git/${id}-${reviewer}.json`) => {
    const sha = git(lane(id), "rev-parse", "HEAD");
    const data = { sha, reviewer, verdict: "PASS", sessionId: `${sha}-${reviewer}`, summary: "Fixture review", ...overrides };
    writeFileSync(join(root, evidence), JSON.stringify(data));
    return reviewArgs(id, reviewer, evidence, sha);
  };
  const approve = async (id) => {
    for (const reviewer of reviewers) await good(...report(id, reviewer));
  };
  const ready = async (id, ...args) => {
    await good("ready", id, ...args);
    await approve(id);
  };
  const tip = () => git(root, "rev-parse", "lanes/integration");
  const show = (file) => git(root, "show", `lanes/integration:${file}`);
  return { root, cli, good, bad, ready, approve, reviewArgs, report, lane, add, commit, swap, tip, show, log: env.CARGO_FAKE_LOG };
}
const cases = [];
const test = (...args) => cases.push(args);
const T = ["--title", "feat(link): add a part"];
const sourceCount = (text) => Number(text.match(/소스 파일 \(테스트 제외\) \| (\d+)/)[1]);

test("같은 이슈를 동시에 맡으면 하나만 성공하고, 겹치는 이슈도 하나만 시작된다", { skip }, async () => {
  const r = fresh();
  const same = await Promise.all(Array.from({ length: 8 }, () => r.cli(["start", "M9-01"])));
  assert.equal(same.filter((x) => x.code === 0).length, 1, same.map((x) => x.out).join("\n---\n"));
  // M9-E01과 M9-E03은 둘 다 PRD-1 7장을 고친다.
  const clash = await Promise.all(["M9-E01", "M9-E03", "M9-E01", "M9-E03"].map((id) => r.cli(["start", id])));
  assert.equal(clash.filter((x) => x.code === 0).length, 1);
  const apart = await Promise.all(["M9-E02", "M9-E04", "M9-E08", "M9-26a"].map((id) => r.cli(["start", id])));
  assert.deepEqual(apart.map((x) => x.code), [0, 0, 0, 0], apart.map((x) => x.out).join("\n"));
  await r.bad(/선행이 아직 끝나지 않음: M9-01/, "start", "M9-02");
  assert.match(await r.good("status"), /M9-26a 작업 중/);
});

test("각자 센 파일 수가 달라도 합친 인벤토리는 맞다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E04")]);
  await r.good("widen", "M9-E04", "crates/rete-link/src/other.rs");
  const before = sourceCount(r.show("docs/prd/INVENTORY.md"));
  r.add("M9-01", "crates/rete-link/src/module_gate/fixture.rs", "// a\n");
  r.add("M9-E04", "crates/rete-link/src/other.rs", "// b\n");
  for (const id of ["M9-01", "M9-E04"]) {
    r.commit(id);
    assert.equal(sourceCount(readFileSync(join(r.lane(id), "docs/prd/INVENTORY.md"), "utf8")), before + 1);
    await r.ready(id, ...T);
  }
  // 동시에 합치면 하나는 기다리지 않고 거절되고, 다시 하면 된다.
  const both = await Promise.all([r.cli(["merge", "M9-01"], { CARGO_FAKE_SLEEP: "1" }), r.cli(["merge", "M9-E04"], { CARGO_FAKE_SLEEP: "1" })]);
  assert.deepEqual(both.map((x) => x.code).sort(), [0, 1], both.map((x) => x.out).join("\n"));
  await r.good("merge", both[0].code ? "M9-01" : "M9-E04");
  assert.equal(sourceCount(r.show("docs/prd/INVENTORY.md")), before + 2);
  assert.match(git(r.root, "log", "-1", "--format=%B", "lanes/integration"), /\(M9-01\)|\(M9-E04\)/);
  assert.ok(!existsSync(r.lane("M9-01")) && !existsSync(r.lane("M9-E04")));
  assert.equal(git(r.root, "for-each-ref", "refs/lanes/merged").split("\n").length, 2);
});

test("같은 줄을 고친 충돌은 통합 브랜치를 건드리지 않고 돌려보내며, sync로 풀면 합쳐진다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E04")]);
  const file = "docs/prd/gen_inventory.py";
  for (const [id, word] of [["M9-01", "one"], ["M9-E04", "two"]]) {
    r.swap(id, file, "# 소유 선언:", `# 소유 선언 ${word}:`);
    r.commit(id);
    await r.ready(id, ...T);
  }
  await r.good("merge", "M9-01");
  const tip = r.tip();
  await r.bad(/먼저 합쳐진 작업과 충돌함: docs\/prd\/gen_inventory\.py/, "merge", "M9-E04");
  assert.equal(r.tip(), tip);
  assert.match(await r.good("status"), /M9-E04 되돌아옴/);
  await r.bad(/충돌을 풀어야 함/, "sync", "M9-E04");
  await r.bad(/남은 파일: docs\/prd\/gen_inventory\.py/, "sync", "M9-E04");
  const p = join(r.lane("M9-E04"), file);
  writeFileSync(p, readFileSync(p, "utf8").replace(/<{7}[^\n]*\n[\s\S]*?>{7}[^\n]*\n/, '# 소유 선언 one two: "모듈: 식별자 식별자 ..."\n'));
  r.commit("M9-E04", "resolve");
  await r.ready("M9-E04"); // 제목은 지난 것을 쓴다
  await r.good("merge", "M9-E04");
  assert.match(r.show(file), /소유 선언 one two/);
});

test("글자로는 충돌하지 않지만 합치면 깨지는 조합을 막는다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E02")]);
  // 한쪽은 문서의 절 이름을 바꾸고, 다른 쪽은 옛 이름을 새로 가리킨다. 각자는 통과한다.
  r.swap("M9-E02", "docs/prd/M4-entitlement-design.md", "## 6. Design decisions log", "## 8. Design decisions log");
  r.swap("M9-01", "scripts/harness/issues.json", '"scripts/fixture/M9-24/"', '"docs/prd/M4-entitlement-design.md#6"');
  for (const id of ["M9-E02", "M9-01"]) {
    r.commit(id);
    await r.ready(id, ...T);
  }
  await r.good("merge", "M9-E02");
  const tip = r.tip();
  await r.bad(/검증에 실패함[\s\S]*FAIL issues/, "merge", "M9-01");
  assert.equal(r.tip(), tip);
});

test("테스트가 실패하면 합치지 않는다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/BROKEN", "x\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  const tip = r.tip();
  await r.bad(/FAIL rust/, "merge", "M9-01");
  assert.equal(r.tip(), tip);
  assert.ok(existsSync(r.lane("M9-01")));
});

test("범위 밖 변경은 ready에서 막히고, widen은 다른 작업과 겹치지 않을 때만 된다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-E04"), r.good("start", "M9-E08")]);
  r.add("M9-E04", "docs/prd/PRD-2-protocol.md", ""); // 변화 없음
  r.swap("M9-E04", "docs/prd/PRD-2-protocol.md", "## 부록 C. extension_id 배정표 (동결)", "## 부록 C. extension_id 배정표 (동결)\n\n덧붙임");
  r.swap("M9-E04", "docs/prd/M9-issues.md", "### M9-E05. M9-E05 제목", "### M9-E05. 고친 제목");
  r.commit("M9-E04");
  await r.bad(/PRD-2-protocol\.md#부록 C\n\s+docs\/prd\/M9-issues\.md#M9-E05|M9-issues\.md#M9-E05\n\s+docs\/prd\/PRD-2-protocol\.md#부록 C/, "ready", "M9-E04", ...T);
  await r.bad(/M9-E08가 쓰는 중/, "widen", "M9-E04", "docs/prd/PRD-3-policy-entitlement.md#9");
  await r.bad(/상대 경로/, "widen", "M9-E04", "../x");
  await r.bad(/사용자 승인이 필요함/, "widen", "M9-E04", "docs/prd/PRD-2-protocol.md#부록 C");
  await r.bad(/함께 쓰는 파일/, "widen", "M9-E04", "docs/prd/gen_inventory.py");
  await r.bad(/scope module은\(는\)/, "ready", "M9-E04", "--title", "feat(module): x");
  await r.good("widen", "M9-E04", "docs/prd/PRD-2-protocol.md#부록 C", "--approved");
  await r.good("widen", "M9-E04", "docs/prd/M9-issues.md#M9-E05");
  await r.ready("M9-E04", ...T);
  await r.good("resume", "M9-E04"); // 읽기만 한 resume은 넘긴 작업을 되돌리지 않는다
  assert.match(await r.good("status"), /M9-E04 합칠 준비됨 · .*남은 수용 기준/);
  r.add("M9-E04", "docs/prd/M9-E04-result.md", "late\n");
  r.commit("M9-E04");
  await r.bad(/ready 뒤의 커밋/, "merge", "M9-E04");
});

test("통합 도중 강제로 꺼져도 브랜치는 그대로고 다시 합칠 수 있다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  const tip = r.tip();
  const p = r.cli(["merge", "M9-01"], { CARGO_FAKE_SLEEP: "3" });
  while (!existsSync(r.log)) await new Promise((ok) => setTimeout(ok, 50));
  p.proc.kill("SIGKILL");
  await p;
  assert.equal(r.tip(), tip);
  await r.good("merge", "M9-01");
  assert.notEqual(r.tip(), tip);
});

test("합친 직후 꺼져 정리가 남았으면 다시 합치지 않고 정리만 한다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  const state = join(r.root, ".git/rete-lanes/M9-01.json");
  const [saved, sha] = [readFileSync(state), git(r.lane("M9-01"), "rev-parse", "HEAD")];
  await r.good("merge", "M9-01");
  const tip = r.tip();
  writeFileSync(state, saved);
  git(r.root, "worktree", "add", "-q", "-b", "lane/M9-01", r.lane("M9-01"), sha);
  assert.match(await r.good("merge", "M9-01"), /작업 폴더만 정리/);
  assert.equal(r.tip(), tip);
  assert.ok(!existsSync(r.lane("M9-01")));
});

test("작업자가 사라진 작업은 resume로 잇고 drop으로 접을 수 있으며 내용은 남는다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01", "first half");
  rmSync(r.lane("M9-01"), { recursive: true });
  assert.match(await r.good("status"), /폴더가 없거나 깨짐/);
  assert.match(await r.good("resume", "M9-01"), /first half/);
  r.add("M9-01", "crates/rete-module/b.txt", "uncommitted\n");
  await r.good("hold", "M9-01", "--why", "크레이트 이름을 정해야 함");
  assert.match(await r.good("status"), /결정 대기[\s\S]*크레이트 이름/);
  await r.good("drop", "M9-01");
  const kept = git(r.root, "for-each-ref", "--format=%(refname)", "refs/lanes/dropped/M9-01");
  assert.equal(git(r.root, "show", `${kept}:crates/rete-module/b.txt`), "uncommitted");
  await r.good("start", "M9-01");
});

test("원래 브랜치가 앞서 나가도 먼저 흡수하고, land는 fast-forward로 반영한다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  writeFileSync(join(r.root, "NOTES.txt"), "mine\n");
  git(r.root, "add", "NOTES.txt");
  git(r.root, "commit", "-qm", "user commit");
  await r.good("merge", "M9-01");
  assert.equal(r.show("NOTES.txt"), "mine");
  writeFileSync(join(r.root, "NOTES.txt"), "dirty\n");
  await r.bad(/커밋하지 않은 변경/, "land");
  git(r.root, "checkout", "-q", "--", "NOTES.txt");
  // 이 환경에서 돌지 못한 묶음은 이름을 대고 넘기기 전에는 반영하지 않는다.
  await r.bad(/반영하지 않음:[\s\S]*client-ui: client\/node_modules 없음[\s\S]*--accept-unrun client-ui,android/, "land");
  assert.notEqual(git(r.root, "rev-parse", "main"), r.tip());
  assert.match(await r.good("status"), /전체 검사: 지금 커밋에서 통과/);
  await r.good("land", "--accept-unrun", "client-ui,android,ios");
  assert.equal(git(r.root, "rev-parse", "main"), r.tip());
});

test("편집 훅: 범위 안은 통과, 밖과 통합 폴더와 lane-worker의 바깥 편집은 거부", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-E04");
  const ask = (file, extra = {}) => {
    const h = run(process.execPath, [join(here, "lane-hook.mjs")], r.root, { input: JSON.stringify({ cwd: r.root, tool_name: "Edit", tool_input: { file_path: file }, ...extra }) });
    assert.equal(h.code, 0, h.err);
    return h.out ? JSON.parse(h.out).hookSpecificOutput?.permissionDecision : undefined;
  };
  assert.equal(ask(join(r.lane("M9-E04"), "docs/prd/PRD-2-protocol.md")), undefined);
  assert.equal(ask(".lanes/M9-E04/docs/prd/M9-E04-result.md"), undefined);
  assert.equal(ask(join(r.lane("M9-E04"), "crates/rete-proto/src/lib.rs")), "deny");
  assert.equal(ask(join(r.root, ".lanes/_integration/README.md")), "deny");
  assert.equal(ask(join(r.root, "README.md")), undefined);
  assert.equal(ask(join(r.root, "README.md"), { agent_type: "lane-worker" }), "deny");
  assert.equal(ask(join(tmp, "note.txt"), { agent_type: "lane-worker" }), undefined);
});

test("작업 폴더가 깨져 있어도 원래 폴더를 건드리지 않는다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E04")]);
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  writeFileSync(join(r.root, "README.md"), "내가 고치던 것\n");
  const main = git(r.root, "rev-parse", "main");
  // 지난 통합 폴더에서 git이 모르는 찌꺼기만 남은 경우
  mkdirSync(join(r.root, ".lanes/_integration/client/node_modules"), { recursive: true });
  await r.good("merge", "M9-01");
  // 작업 폴더의 .git만 사라진 경우
  rmSync(join(r.lane("M9-E04"), ".git"));
  writeFileSync(join(r.lane("M9-E04"), "keep.txt"), "x\n");
  assert.match(await r.good("status"), /M9-E04의 작업 폴더가 없거나 깨짐/);
  await r.bad(/깨짐/, "ready", "M9-E04", ...T);
  await r.good("resume", "M9-E04");
  await r.good("drop", "M9-E04");
  assert.equal(readFileSync(join(r.root, "README.md"), "utf8"), "내가 고치던 것\n");
  assert.deepEqual([git(r.root, "rev-parse", "main"), git(r.root, "symbolic-ref", "--short", "HEAD")], [main, "main"]);
  assert.ok(readdirSync(join(r.root, ".lanes/_lost")).some((d) => existsSync(join(r.root, ".lanes/_lost", d, "keep.txt"))));
});

test("합치는 동안 생긴 커밋과 변경은 들어가지도 사라지지도 않는다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/a.txt", "a\n");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  const p = r.cli(["merge", "M9-01"], { CARGO_FAKE_SLEEP: "2" });
  while (!existsSync(r.log)) await new Promise((ok) => setTimeout(ok, 50));
  r.add("M9-01", "README.md", "범위 밖\n");
  r.commit("M9-01", "late");
  r.add("M9-01", "crates/rete-module/late.txt", "late\n");
  const done = await p;
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /작업 폴더를 남김/);
  assert.equal(r.show("README.md"), git(r.root, "show", "main:README.md"));
  assert.ok(existsSync(join(r.lane("M9-01"), "crates/rete-module/late.txt")));
  assert.match(await r.good("status"), /M9-01 작업 중 .*범위 밖 README\.md/);
});

test("동결된 절은 문서째로 넓혀도 막고, 승인 기록이 있는 변경만 통과한다", { skip }, async () => {
  const r = fresh();
  const doc = "docs/prd/PRD-2-protocol.md";
  await r.good("start", "M9-E04");
  await r.bad(/사용자 승인이 필요함: .*부록 D/, "widen", "M9-E04", doc);
  assert.match(await r.good("widen", "M9-E04", `${doc}#부록 D`, "--approved"), /Approved-Change: docs\/prd\/PRD-2-protocol\.md#부록 D/);
  r.swap("M9-E04", doc, r.show(doc).match(/^## 부록 D.*$/m)[0], `${r.show(doc).match(/^## 부록 D.*$/m)[0]}\n\n시험용 설명.`);
  r.commit("M9-E04", `explain\n\nApproved-Change: ${doc}#부록 D`);
  await r.ready("M9-E04", ...T);
  await r.good("merge", "M9-E04");
  assert.match(git(r.root, "log", "-1", "--format=%B", "lanes/integration"), /^Approved-Change: .*부록 D$/m);
});

test("시작하다 꺼진 작업도 범위를 지키고 되살아나며, 남의 이슈 절로는 넓힐 수 없다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-E03");
  // 상태만 적고 꺼진 경우: 브랜치와 폴더가 없다
  git(r.root, "worktree", "remove", "--force", r.lane("M9-E03"));
  git(r.root, "branch", "-qD", "lane/M9-E03");
  await r.bad(/M9-E03와 겹침/, "start", "M9-E01");
  // 상태 없이 브랜치만 남은 경우: 겹치면 되살리지 않는다
  git(r.root, "branch", "lane/M9-E01", "main");
  await r.bad(/M9-E03와 겹침/, "resume", "M9-E01");
  await r.good("resume", "M9-E03");
  assert.ok(existsSync(r.lane("M9-E03")));
  await r.good("start", "M9-E04");
  await r.bad(/M9-E03가 쓰는 중/, "widen", "M9-E04", "docs/prd/M9-issues.md#M9-E03");
});

test("죽은 프로세스가 남긴 잠금을 여럿이 동시에 치워도 한 번에 하나만 들어간다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-E04");
  const lock = join(r.root, ".git/rete-lanes/claims.lock");
  writeFileSync(lock, "999999999");
  utimesSync(lock, 0, 0);
  const all = await Promise.all(Array.from({ length: 10 }, (_, i) => r.cli(["widen", "M9-E04", `scripts/w${i}/`])));
  assert.deepEqual(all.map((x) => x.code), Array(10).fill(0), all.map((x) => x.out).join("\n"));
  const { scope } = JSON.parse(readFileSync(join(r.root, ".git/rete-lanes/M9-E04.json"), "utf8"));
  assert.equal(scope.filter((s) => s.startsWith("scripts/w")).length, 10); // 하나라도 겹쳐 들어가면 서로의 값을 덮어쓴다
});

test("충돌을 풀던 중에 접어도 푼 내용이 남고, sync는 결정 대기를 지우지 않는다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E04")]);
  const file = "docs/prd/gen_inventory.py";
  r.swap("M9-01", file, "# 소유 선언:", "# 소유 선언 one:");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  await r.good("merge", "M9-01");
  await r.good("hold", "M9-E04", "--why", "무엇으로 할지");
  await r.good("sync", "M9-E04");
  assert.match(await r.good("status"), /M9-E04 결정 대기[\s\S]*무엇으로 할지/);
  await r.good("start", "M9-E08");
  r.swap("M9-E08", file, "# 소유 선언 one:", "# 소유 선언 two:");
  r.commit("M9-E08");
  r.swap("M9-E04", file, "# 소유 선언 one:", "# 소유 선언 three:");
  r.commit("M9-E04");
  await r.ready("M9-E08", ...T);
  await r.good("merge", "M9-E08");
  await r.bad(/충돌을 풀어야 함/, "sync", "M9-E04");
  writeFileSync(join(r.lane("M9-E04"), file), "resolved\n");
  await r.good("drop", "M9-E04");
  const kept = git(r.root, "for-each-ref", "--format=%(refname)", "refs/lanes/dropped/M9-E04");
  assert.equal(git(r.root, "show", `${kept}:${file}`), "resolved");
});

test("환경 문제는 코드 탓으로 돌리지 않고, 테스트가 0개면 통과가 아니다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  r.add("M9-01", "crates/rete-module/OFFLINE", "");
  r.commit("M9-01");
  await r.ready("M9-01", ...T);
  const tip = r.tip();
  await r.bad(/환경 문제로 시작하지 못해[\s\S]*환경 문제 rust/, "merge", "M9-01");
  assert.equal(r.tip(), tip);
  assert.match(await r.good("status"), /M9-01 합칠 준비됨/); // 고칠 것이 없으므로 돌려보내지 않는다
  git(r.lane("M9-01"), "mv", "crates/rete-module/OFFLINE", "crates/rete-module/EMPTY");
  r.commit("M9-01");
  await r.ready("M9-01");
  await r.bad(/FAIL rust\n\s+종료 코드는 0이지만 돈 테스트가 0개/, "merge", "M9-01");
  assert.match(await r.good("status"), /M9-01 되돌아옴/);
});

test("자기를 막는 검사를 느슨하게 고친 작업은 이전 검사로 막힌다", { skip }, async () => {
  const r = fresh();
  await r.good("start", "M9-01");
  await r.good("widen", "M9-01", "scripts/harness/");
  r.add("M9-01", "crates/rete-module/src/a.rs", "#[test]\n#[ignore]\nfn a() {}\n");
  r.commit("M9-01");
  await r.bad(/이유 없이 끈 테스트가 1개/, "ready", "M9-01", ...T);
  r.swap("M9-01", "scripts/harness/checks.mjs", "if (y > x) out.push", "if (false) out.push");
  r.commit("M9-01");
  // 작업 폴더 안의, 고친 도구로 넘기는 경우
  const own = run(process.execPath, ["scripts/harness/parallel.mjs", "ready", "M9-01", ...T], r.lane("M9-01"));
  assert.equal(own.code, 0, own.out + own.err);
  await r.approve("M9-01");
  const tip = r.tip();
  await r.bad(/고치기 전의 검사로는 실패함[\s\S]*이유 없이 끈 테스트/, "merge", "M9-01");
  assert.equal(r.tip(), tip);
  git(r.lane("M9-01"), "commit", "-q", "--allow-empty", "-m", "why\n\nApproved-Change: scripts/harness/");
  await r.ready("M9-01");
  assert.match(await r.good("merge", "M9-01"), /사용자가 승인한 변경임/);
});

test("나눈 조각은 함께 진행하고, 이슈는 조각이 모두 끝난 뒤에만 맡을 수 있다", { skip }, async () => {
  const r = fresh();
  const list = "scripts/harness/issues.json";
  const finish = (id) => {
    const p = join(r.lane(id), list);
    const all = JSON.parse(readFileSync(p, "utf8"));
    all.issues["M9-26"].parts[id.at(-1)].done = true;
    writeFileSync(p, `${JSON.stringify(all, null, 2)}\n`);
  };
  await r.bad(/조각부터 맡길 것/, "start", "M9-26");
  await r.bad(/끝나지 않음: M9-26a/, "start", "m9-26C");
  const both = await Promise.all(["M9-26a", "M9-26b"].map((id) => r.cli(["start", id])));
  assert.deepEqual(both.map((x) => x.code), [0, 0], both.map((x) => x.out).join("\n"));
  for (const id of ["M9-26a", "M9-26b"]) {
    r.add(id, `scripts/strings/${id.at(-1)}/x.txt`, "x\n");
    finish(id);
  }
  // 다른 조각의 항목은 고칠 수 없다.
  r.swap("M9-26a", list, "scripts/strings/b/", "scripts/strings/bb/");
  r.commit("M9-26a");
  await r.bad(/issues\.json#M9-26b/, "ready", "M9-26a", ...T);
  r.swap("M9-26a", list, "scripts/strings/bb/", "scripts/strings/b/");
  r.commit("M9-26a");
  r.commit("M9-26b");
  for (const id of ["M9-26a", "M9-26b"]) {
    await r.ready(id, ...T);
    await r.good("merge", id);
  }
  await r.bad(/이미 끝난 이슈/, "start", "M9-26a");
  await r.bad(/끝나지 않음: M9-26c/, "start", "M9-26");
  await r.good("start", "M9-26c");
  r.add("M9-26c", "scripts/strings/c/x.txt", "x\n");
  finish("M9-26c");
  r.commit("M9-26c");
  await r.ready("M9-26c", ...T);
  await r.good("merge", "M9-26c");
  await r.good("start", "M9-26");
  // 지운 테스트의 이유는 합친 커밋에도 남아야 통합 쪽 검사를 통과한다.
  const spike = "crates/rete-proto/tests/envelope_spike.rs";
  await r.good("widen", "M9-26", spike);
  r.swap("M9-26", spike, "#[test]\n", "");
  r.commit("M9-26", "drop one\n\nTests-Removed: 다른 시험이 같은 것을 본다");
  // 이슈 문서에서 닫으면 끝난 것으로 읽고, 매핑 표를 고치라고 알린다.
  const doc = "docs/prd/M9-issues.md";
  const body = readFileSync(join(r.lane("M9-26"), doc), "utf8").match(/^### M9-26\.[\s\S]*?(?=^### )/m)[0];
  r.swap("M9-26", doc, body, body.replaceAll("- [ ]", "- [x]").replace("- 상태: 미착수", "- 상태: 완료"));
  r.commit("M9-26");
  await r.ready("M9-26", ...T);
  await r.good("merge", "M9-26");
  assert.match(git(r.root, "log", "-1", "--format=%B", "lanes/integration"), /^Tests-Removed: 다른 시험/m);
  assert.match(await r.good("plan"), /매핑 표\(docs\/prd\/M\*-issue-map\.md\)에는 아님: M9-26/);
});

test("결정이 필요한 이슈와 배정하지 않는 이슈는 시작할 수 없고 plan이 알린다", { skip }, async () => {
  const r = fresh();
  await r.bad(/사용자가 먼저 정해야 함: 이름을 정해야 함/, "start", "M9-30");
  await r.bad(/배정하지 않는 이슈/, "start", "#35");
  await r.bad(/이미 끝난 이슈/, "start", "M0-01");
  await r.bad(/문서에도 .*에도 없음/, "start", "GH-99999");
  const out = await r.good("plan", "--max", "20");
  assert.match(out, /사용자가 정해야 풀림:\n\s+M9-30: 이름을 정해야 함/);
  assert.match(out, /GH-33/);
  assert.doesNotMatch(out.split("사용자가 정해야")[0], /M9-30|M0-|M9-02/);
  await r.good("start", "#33");
  assert.ok(existsSync(r.lane("GH-33")));
  // 문서에서 닫기 전까지 다시 나오는 이슈는 앞서 합친 적이 있다고 알린다.
  r.add("GH-33", "scripts/fixture/GH-33/x.txt", "x\n");
  r.commit("GH-33");
  await r.ready("GH-33", ...T);
  await r.good("merge", "GH-33");
  assert.match(await r.good("plan", "--max", "20"), /GH-33 .*앞서 1번 합침/);
  assert.match(git(r.root, "log", "-1", "--format=%s", "lanes/integration"), /\(#33\)$/);
});

test("GitHub 종료 대기는 배정하지 않고 선행이 끝나야 후속을 시작할 수 있다", { skip }, async () => {
  const r = fresh();
  const [prerequisite, closed, parent, next, nextPart] =
    ["GH-19801", "GH-19802", "GH-19803", "GH-19804", "GH-19805"];
  const part = `${parent}a`;
  const scope = (id) => `scripts/fixture/${id}/`;
  const title = (id) => `Closed dependency fixture (${id})`;
  const path = "scripts/harness/issues.json";
  const list = JSON.parse(readFileSync(join(r.root, path), "utf8"));
  const register = (id, state, dependencies = {}) => {
    const github = Number(id.slice(3));
    list.githubStates[github] = state;
    list.issues[id] = { github, title: title(id), scope: { 추정: [scope(id)] }, ...dependencies };
  };
  const snapshot = () => {
    writeFileSync(join(r.root, path), JSON.stringify(list));
    git(r.root, "add", path);
    git(r.root, "commit", "-qm", "closed dependency fixture snapshot");
    return git(r.root, "rev-parse", "HEAD");
  };

  register(prerequisite, "OPEN");
  register(closed, "CLOSED", { hard: { 추정: [prerequisite] } });
  register(parent, "CLOSED", {
    partial: { 추정: [prerequisite] },
    parts: { a: { title: title(part), scope: { 추정: [scope(part)] } } },
  });
  register(next, "OPEN", { hard: { 추정: [closed, parent] } });
  register(nextPart, "OPEN", { hard: { 추정: [part] } });
  const before = snapshot();

  const pending = [closed, parent, part];
  const successors = [next, nextPart];
  const current = await r.good("plan", "--max", "100");
  assert.ok(current.includes(scope(prerequisite)), current);
  for (const id of [...pending, ...successors]) assert.ok(!current.includes(scope(id)), current);

  const forecast = await r.good("plan", "--all", "--max", "100");
  const prerequisiteAt = forecast.indexOf(title(prerequisite));
  assert.ok(prerequisiteAt >= 0, forecast);
  for (const id of pending) assert.ok(!forecast.includes(title(id)), forecast);
  for (const id of successors) assert.ok(forecast.indexOf(title(id)) > prerequisiteAt, forecast);

  for (const id of pending) await r.bad(/GitHub 종료/, "start", id);
  for (const id of successors) {
    const result = await r.cli(["start", id]);
    assert.equal(result.code, 1, result.out);
    assert.ok(!existsSync(r.lane(id)));
  }

  // start는 통합 브랜치를 읽으므로 새 GitHub 스냅샷을 거기에도 반영한다.
  list.githubStates[list.issues[prerequisite].github] = "CLOSED";
  git(r.root, "update-ref", "refs/heads/lanes/integration", snapshot(), before);
  const released = await r.good("plan", "--max", "100");
  for (const id of pending) assert.ok(!released.includes(scope(id)), released);
  for (const id of successors) {
    assert.ok(released.includes(scope(id)), released);
    await r.good("start", id);
    assert.ok(existsSync(r.lane(id)));
  }
});

test("두 작업이 다시 만든 매니페스트가 충돌하면 도구가 다시 만든다", { skip }, async () => {
  const r = fresh();
  await Promise.all([r.good("start", "M9-01"), r.good("start", "M9-E04")]);
  const gen = "crates/rete-module/scripts/generate_seed_manifests.py";
  const out = "docs/prd/M0-04-seed-sources.md";
  const make = (id) => assert.equal(python(r.lane(id), [gen]).code, 0);
  // 생성기의 서로 다른 줄을 고치면 생성물은 같은 자리에서 충돌한다.
  const line = r.show(gen).match(/^ +"- 재현: .*$/m)[0];
  r.swap("M9-01", gen, line, `${line}\n        "- 하나",`);
  make("M9-01");
  r.commit("M9-01");
  const head = r.show(gen).match(/^ROOT = .*$/m)[0];
  r.swap("M9-E04", gen, head, `# 설명\n${head}`);
  make("M9-E04");
  r.commit("M9-E04");
  for (const id of ["M9-01", "M9-E04"]) {
    await r.ready(id, ...T);
    await r.good("merge", id);
  }
  assert.match(r.show(out), /^- 하나$/m);
  assert.match(r.show(gen), /^# 설명$/m);
});

test("CMP-01 scope checks committed, staged and untracked changes", { skip }, async () => {
  const r = fresh();
  const id = "CMP-01";
  const path = "scripts/harness/issues.json";
  const list = JSON.parse(readFileSync(join(r.root, path), "utf8"));
  list.issues[id] = { title: "Comparison fixture", github: 1999, scope: { 추정: ["scripts/fixture/CMP-01/"] } };
  list.githubStates = { ...list.githubStates, 1999: "OPEN" };
  writeFileSync(join(r.root, path), JSON.stringify(list));
  git(r.root, "add", path);
  git(r.root, "commit", "-qm", "register comparison issue");
  await r.good("start", "cmp-01");
  r.add(id, "scripts/fixture/CMP-01/allowed.txt", "allowed\n");
  assert.match(await r.good("scope", id), /통과/);
  r.add(id, "outside/새 파일.txt", "untracked\n");
  await r.bad(/outside\/새 파일\.txt/, "scope", id);
  await r.bad(/outside\/새 파일\.txt/, "ready", id, ...T);
  rmSync(join(r.lane(id), "outside"), { recursive: true });
  const tracked = "README.md";
  const original = readFileSync(join(r.lane(id), tracked));
  r.add(id, tracked, "\nstaged change\n");
  git(r.lane(id), "add", tracked);
  writeFileSync(join(r.lane(id), tracked), original);
  await r.bad(/README\.md/, "scope", id);
  git(r.lane(id), "reset", "-q", "HEAD", "--", tracked);
  r.add(id, tracked, "\ncommitted change\n");
  r.commit(id);
  await r.bad(/README\.md/, "scope", id);
  git(r.lane(id), "checkout", "HEAD^", "--", tracked);
  r.commit(id);
  await r.ready(id, ...T);
  await r.good("merge", id, "--no-test");
  assert.match(git(r.root, "log", "-1", "--format=%B", "lanes/integration"), /^Lane: CMP-01 /m);
});

const issueListPath = "scripts/harness/issues.json";
const githubStateScope = `${issueListPath}#githubStates`;

test("issue list widen grants only existing issue and part sections without overlap", { skip }, async () => {
  const r = fresh();
  const owner = "M9-E04";
  const peer = "M9-E08";
  await r.good("start", owner);
  await r.good("start", peer);
  for (const section of ["M9-26", "M9-26a"]) {
    await r.good("widen", owner, `${issueListPath}#${section}`);
  }
  await r.bad(/CMP-25.*절이 없음/, "widen", owner, `${issueListPath}#CMP-25`);
  await r.bad(/머리말.*절이 없음/, "widen", owner, `${issueListPath}#머리말`);
  await r.bad(/M9-E08가 쓰는 중/, "widen", owner, `${issueListPath}#${peer}`);
  await r.bad(/M9-E04가 쓰는 중/, "widen", peer, `${issueListPath}#M9-26a`);

  const list = JSON.parse(r.show(issueListPath));
  const file = join(r.lane(owner), issueListPath);
  list.issues["M9-26"].note = "Issue edit";
  list.issues["M9-26"].parts.a.title = "Part edit";
  writeFileSync(file, JSON.stringify(list));
  assert.match(await r.good("scope", owner), /통과 \(1개 변경 경로\)/);
  list.issues["M9-26"].parts.b.title = "Outside part edit";
  writeFileSync(file, JSON.stringify(list));
  await r.bad(/issues\.json#M9-26b/, "scope", owner);
});

test("githubStates widen coexists with implicit issue sections and grants only the snapshot", { skip }, async () => {
  const r = fresh();
  const owner = "M9-E04";
  const peer = "M9-E08";
  await r.good("start", owner);
  await r.good("start", peer);
  await r.good("widen", owner, githubStateScope);
  await r.bad(/M9-E04가 쓰는 중/, "widen", peer, githubStateScope);
  for (const whole of [issueListPath, "scripts/harness/"]) {
    await r.bad(/M9-E04가 쓰는 중/, "widen", peer, whole);
  }
  for (const invalid of [
    `${issueListPath}#missing`,
    `${issueListPath}#머리말`,
    `${issueListPath}#M9-E08`,
    `${githubStateScope}#missing`,
    `${githubStateScope}#`,
    `${issueListPath}##githubStates`,
    `${githubStateScope} `,
    `./${githubStateScope}`,
  ]) {
    const result = await r.cli(["widen", owner, invalid]);
    assert.equal(result.code, 1, `widen accepted ${JSON.stringify(invalid)}: ${result.out}`);
  }

  const baseline = JSON.parse(r.show(issueListPath));
  const write = (id, list) => writeFileSync(join(r.lane(id), issueListPath), JSON.stringify(list));
  const snapshot = structuredClone(baseline);
  snapshot.githubStates[35] = "CLOSED";
  write(owner, snapshot);
  assert.match(await r.good("scope", owner), /통과 \(1개 변경 경로\)/);
  write(peer, snapshot);
  await r.bad(/scripts\/harness\/issues\.json#githubStates/, "scope", peer);

  const ownIssue = structuredClone(baseline);
  ownIssue.issues[peer].note = "own issue edit";
  write(peer, ownIssue);
  assert.match(await r.good("scope", peer), /통과 \(1개 변경 경로\)/);
  const withoutSnapshot = structuredClone(baseline);
  delete withoutSnapshot.githubStates;
  write(peer, withoutSnapshot);
  await r.bad(/scripts\/harness\/issues\.json#githubStates/, "scope", peer);

  const mixed = structuredClone(snapshot);
  mixed.issues[peer].note = "other lane's issue edit";
  mixed.issues["M9-26"].parts.a.title = "other lane's part edit";
  write(owner, mixed);
  await r.bad(/issues\.json#M9-E08/, "scope", owner);
  await r.bad(/issues\.json#M9-26a/, "scope", owner);

  write(owner, { ...snapshot, outside: { ...snapshot.outside, "M9-E04": "new outside metadata" } });
  await r.bad(/issues\.json#머리말/, "scope", owner);
  write(owner, { ...baseline, githubStates: [] });
  assert.throws(() => parse(r.lane(owner)), /githubStates 객체 필요/);
  write(owner, { ...baseline, githubStates: { 35: "MERGED" } });
  assert.throws(() => parse(r.lane(owner)), /githubStates: GitHub #35 번호 또는 상태 오류/);
});

test("existing whole-file and directory widen still exclude other issue lanes", { skip }, async () => {
  for (const whole of [issueListPath, "scripts/harness/"]) {
    const r = fresh();
    await r.good("start", "M9-E04");
    await r.good("widen", "M9-E04", whole);
    await r.bad(/진행 중인 M9-E04와 겹침/, "start", "M9-E08");
  }
});

test("githubStates widen requires the section in the tracked issues list", { skip }, async () => {
  const r = fresh();
  const id = "M9-E04";
  const tracked = join(r.root, issueListPath);
  const baseline = readFileSync(tracked, "utf8");
  const list = JSON.parse(baseline);
  delete list.githubStates;
  writeFileSync(tracked, JSON.stringify(list));
  git(r.root, "add", "--", issueListPath);
  git(r.root, "commit", "-qm", "fixture without tracked GitHub states");
  await r.good("start", id);
  writeFileSync(join(r.lane(id), issueListPath), baseline);
  await r.bad(/githubStates.*절이 없음/, "widen", id, githubStateScope);
  await r.bad(/issues\.json#githubStates/, "scope", id);
});

test("githubStates section keeps all other sections when the snapshot was absent", () => {
  const lane = { id: "M9-E04", scope: [githubStateScope] };
  const before = {
    about: "header",
    generated: [{ run: "fixture", files: ["generated.txt"] }],
    shared: { "shared.txt": "shared metadata" },
    outside: { "GH-99": "excluded" },
    issues: { "M9-26": { note: "issue body", parts: { a: { title: "part body" } } } },
  };
  const after = { ...before, githubStates: { 35: "CLOSED" } };
  const check = (next) => violations(lane, {}, [issueListPath],
    () => JSON.stringify(before), () => JSON.stringify(next));
  assert.deepEqual(check(after), []);
  const originalSections = sections(issueListPath, JSON.stringify(before));
  const updatedSections = sections(issueListPath, JSON.stringify(after));
  assert.deepEqual(JSON.parse(updatedSections.get("githubStates")), after.githubStates);
  updatedSections.delete("githubStates");
  assert.deepEqual(updatedSections, originalSections);
  assert.deepEqual([...originalSections.keys()].sort(), ["M9-26", "M9-26a", "머리말"].sort());

  for (const key of ["about", "generated", "shared", "outside"]) {
    const changed = { ...after, [key]: null };
    const removed = { ...after };
    delete removed[key];
    for (const next of [changed, removed]) {
      assert.deepEqual(check(next), [`${issueListPath}#머리말`], key);
    }
  }
  assert.deepEqual(check({ ...after, extraMetadata: true }), [`${issueListPath}#머리말`]);
  assert.deepEqual(check({ ...after, issues: {} }).sort(),
    [`${issueListPath}#M9-26`, `${issueListPath}#M9-26a`]);
  assert.deepEqual(check({ ...after, issues: { ...after.issues, "M9-E08": { note: "added" } } }),
    [`${issueListPath}#M9-E08`]);
});

test("issues.json rejects collisions between reserved sections, issue IDs and part keys", () => {
  const cases = [
    { githubStates: {} },
    { github: { parts: { States: {} } } },
    { 머리말: {} },
    { 머리: { parts: { 말: {} } } },
    { "M9-26": { parts: { a: {} } }, "M9-26a": {} },
    { "M9-26a": {}, "M9-26": { parts: { a: {} } } },
    { "M9-26": { parts: { ab: {} } }, "M9-26a": { parts: { b: {} } } },
  ];
  for (const issues of cases) {
    const list = { githubStates: { 35: "OPEN" }, issues };
    assert.throws(() => sections(issueListPath, JSON.stringify(list)),
      `colliding sections were accepted: ${JSON.stringify(issues)}`);
  }
});

test("inherited paths are not shared unless explicitly listed", () => {
  const lane = { id: "M9-01", scope: [] };
  const paths = ["constructor", "toString", "__proto__"];
  for (const path of paths) {
    assert.equal(mayTouch(lane, {}, path), false);
    assert.equal(mayTouch(lane, { [path]: true }, path), true);
  }
  assert.deepEqual(violations(lane, {}, paths), paths);
});

test("merge --no-test requires independent review evidence for the exact ready SHA", { skip }, async () => {
  const r = fresh();
  const id = "M9-01";
  await r.good("start", id);
  r.add(id, "crates/rete-module/reviewed.txt", "original\n");
  r.commit(id);
  await r.good("ready", id, ...T);
  const tip = r.tip();
  const first = git(r.lane(id), "rev-parse", "HEAD");
  const gate = /독립 검토 PASS 2건/;
  await r.bad(gate, "merge", id, "--no-test");
  const [one, two] = reviewers;
  await r.bad(/--reviewer/, ...r.report(id, "reviewer-one"));
  await r.bad(/JSON 보고서/, ...r.reviewArgs(id, one, "missing.json"));
  await r.bad(/JSON 보고서/, ...r.reviewArgs(id, one, ".git/HEAD"));
  for (const invalid of [{ sha: "old" }, { reviewer: two }, { verdict: "FAIL" }, { sessionId: " " }, { summary: "" }]) {
    await r.bad(/검토 보고서/, ...r.report(id, one, invalid));
  }
  const args = r.report(id, one);
  const worker = run(process.execPath, [join(r.root, "scripts/harness/parallel.mjs"), ...args], r.lane(id));
  assert.equal(worker.code, 1, worker.out + worker.err);
  assert.match(worker.err, /조정자가 원래 작업 폴더/);
  await r.good(...args);
  await r.bad(/중복 검토자/, ...args);
  await r.bad(/중복 검토자/, ...r.report(id, two, { sessionId: ` ${first}-${one} ` }));
  await r.bad(/중복 검토자/, ...r.report(id, two, {}, args.at(-1)));
  r.report(id, one);
  await r.bad(gate, "merge", id, "--no-test");
  await r.good(...r.report(id, two));
  r.report(id, one, { summary: "Edited after approval" });
  await r.bad(/검토 증거가 변경됨/, "merge", id, "--no-test");
  rmSync(join(r.root, args.at(-1)));
  await r.bad(/JSON 보고서/, "merge", id, "--no-test");
  r.report(id, one);
  r.add(id, "outside-merge.txt", "untracked\n");
  await r.bad(/outside-merge\.txt/, "merge", id, "--no-test");
  rmSync(join(r.lane(id), "outside-merge.txt"));
  r.add(id, "crates/rete-module/reviewed.txt", "new revision\n");
  r.commit(id);
  await r.bad(/ready 뒤의 커밋/, "merge", id, "--no-test");
  await r.good("ready", id);
  await r.bad(/검토 SHA가 ready SHA와 다름/, ...r.reviewArgs(id, one, args.at(-1), first));
  await r.bad(gate, "merge", id, "--no-test");
  assert.equal(r.tip(), tip);
  await r.approve(id);
  const sha = git(r.lane(id), "rev-parse", "HEAD");
  await r.good("merge", id, "--no-test");
  const log = git(r.root, "log", "-1", "--format=%B", "lanes/integration");
  const reviews = [...log.matchAll(/^Lane-Review: (.+)$/gm)].map(([, json]) => JSON.parse(json));
  assert.deepEqual(reviews.map((r) => r.reviewer), reviewers);
  for (const review of reviews) {
    assert.equal(review.sha, sha);
    assert.equal(review.verdict, "PASS");
    assert.equal(review.evidence, `.git/${id}-${review.reviewer}.json`);
    assert.equal(review.sessionId, `${sha}-${review.reviewer}`);
    assert.match(review.digest, /^[a-f0-9]{64}$/);
  }
});

const batchIds = batchEdits.map(({ id }) => id);
const batchCommand = ["merge-batch", ...batchIds];
const batchState = (r, id) => join(r.root, ".git/rete-lanes", `${id}.json`);

async function prepareBatch(r, { unreviewed, edits = batchEdits, catalogOnly } = {}) {
  for (const { id, file } of edits) {
    await r.good("start", id);
    if (file !== catalogOnly) await r.good("widen", id, file);
  }
  for (const { id, file, source } of edits) {
    const prefix = existsSync(join(r.lane(id), file)) ? "\n" : "";
    r.add(id, file, `${prefix}${source}\n`);
    r.commit(id);
    await r.good("ready", id, ...T);
    if (id !== unreviewed) await r.approve(id);
  }
}

const batchCargoLog = (r) => readFileSync(`${r.log}.batch`, "utf8").trim().split("\n").sort();
const batchRefs = (r) => git(r.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/lanes");
const batchHeads = (r) => batchIds.map((id) => git(r.lane(id), "rev-parse", "HEAD"));

function assertBatchPreserved(r, refs, heads, edits = batchEdits) {
  assert.equal(batchRefs(r), refs);
  assert.deepEqual(batchHeads(r), heads);
  for (const { id, file } of edits) {
    assert.ok(existsSync(batchState(r, id)), id);
    assert.equal(readFileSync(join(r.lane(id), file), "utf8").trimEnd(),
      git(r.lane(id), "show", `HEAD:${file}`));
  }
}

test("merge-batch publishes both reviewed edits and runs the combined Cargo suites once", { skip }, async () => {
  const r = fresh();
  await prepareBatch(r);
  const base = r.tip();
  const heads = batchHeads(r);
  const result = await r.cli(batchCommand, { CARGO_FAKE_BATCH: "record" });
  assert.equal(result.code, 0, result.out);
  assert.notEqual(r.tip(), base);
  const log = git(r.root, "log", "--format=%B", `${base}..lanes/integration`);
  const trailers = log.split("\n").filter((line) => line.startsWith("Lane: ")).sort();
  assert.deepEqual(trailers, batchIds.map((id, index) => `Lane: ${id} ${heads[index]}`).sort());
  const reviews = [...log.matchAll(/^Lane-Review: (.+)$/gm)].map(([, json]) => JSON.parse(json));
  assert.equal(reviews.length, batchIds.length * reviewers.length);
  for (const [index, { id, file }] of batchEdits.entries()) {
    const sha = heads[index];
    assert.equal(r.show(file), git(r.root, "show", `${sha}:${file}`));
    const ownReviews = reviews.filter((review) => review.sha === sha);
    assert.deepEqual(ownReviews.map((review) => review.reviewer).sort(), [...reviewers].sort());
    for (const { reviewer, verdict, evidence, sessionId, digest } of ownReviews) {
      assert.equal(verdict, "PASS");
      assert.equal(evidence, `.git/${id}-${reviewer}.json`);
      assert.equal(sessionId, `${sha}-${reviewer}`);
      assert.match(digest, /^[a-f0-9]{64}$/);
    }
    assert.ok(!existsSync(r.lane(id)), id);
    assert.ok(!existsSync(batchState(r, id)), id);
    assert.equal(git(r.root, "for-each-ref", "--format=%(refname)", `refs/heads/lane/${id}`), "");
    assert.equal(git(r.root, "rev-parse", `refs/lanes/merged/${id}/${sha.slice(0, 12)}`), sha);
  }
  const combined = batchCargoLog(r);
  assert.deepEqual(combined.filter((line) => line.includes(" --workspace")), ["combined test --workspace --locked"]);
  assert.ok(combined.every((line) => line.startsWith("combined ")));

  const sequential = fresh();
  await prepareBatch(sequential);
  for (const id of batchIds) {
    const merge = await sequential.cli(["merge", id], { CARGO_FAKE_BATCH: "record" });
    assert.equal(merge.code, 0, merge.out);
  }
  assert.deepEqual(batchCargoLog(sequential),
    [...combined, ...combined.map((line) => line.replace(/^combined /, "partial "))].sort());
});

test("merge-batch rejects invalid input and missing or tampered reviews before testing", { skip }, async () => {
  const r = fresh();
  const [first, second] = batchIds;
  await prepareBatch(r, { unreviewed: second });
  const refs = batchRefs(r);
  const heads = batchHeads(r);
  const rejected = async (pattern, args) => {
    await r.bad(pattern, ...args);
    assertBatchPreserved(r, refs, heads);
    assert.ok(!existsSync(r.log), "rejected batch invoked Cargo");
  };
  await rejected(/distinct canonical lane IDs/, ["merge-batch", first]);
  await rejected(/distinct canonical lane IDs/, ["merge-batch", first.toLowerCase(), second]);
  await rejected(/Duplicate lane IDs/i, ["merge-batch", first, second, first]);
  await rejected(/--no-test/, [...batchCommand, "--no-test"]);
  await rejected(/독립 검토 PASS 2건/, batchCommand);

  await r.approve(second);
  const [reviewer] = reviewers;
  const evidence = join(r.root, `.git/${second}-${reviewer}.json`);
  const approved = readFileSync(evidence);
  rmSync(evidence);
  await rejected(/JSON 보고서/, batchCommand);
  writeFileSync(evidence, approved);
  r.report(second, reviewer, { summary: "Changed after approval" });
  await rejected(/검토 증거가 변경됨/, batchCommand);
});

test("merge-batch rejects an out-of-scope gitlink before merge with diff.ignoreSubmodules=all", { skip }, async () => {
  const r = fresh();
  const { id, file, source } = batchEdits[0];
  await r.good("start", id);
  const original = r.tip();
  const lane = r.lane(id);
  git(lane, "config", "diff.ignoreSubmodules", "all");
  await r.good("widen", id, file);
  r.add(id, file, `${source}\n`);
  git(lane, "add", "--", file);
  await r.good("scope", id);

  git(lane, "update-index", "--add", "--cacheinfo", "160000", original, "outside/gitlink");
  git(lane, "commit", "-qm", "include out-of-scope gitlink");
  assert.equal(git(lane, "ls-tree", "HEAD", "--", "outside/gitlink"), `160000 commit ${original}\toutside/gitlink`);
  await r.bad(/쓰기 범위를 벗어남:[\s\S]*outside\/gitlink/, "scope", id);
  assert.equal(r.tip(), original);
});

test("merge-batch rejects a server path removed from integration scope after ready", { skip }, async () => {
  const r = fresh();
  const { id, file } = batchEdits[0];
  const path = join(r.root, issueListPath);
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  const commitCatalog = (message) => {
    writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
    git(r.root, "commit", "-qm", message, "--", issueListPath);
  };
  const scope = catalog.issues[id].scope.추정;
  scope.push(file);
  commitCatalog("grant server path before start");
  await prepareBatch(r, { catalogOnly: file });
  const state = JSON.parse(readFileSync(batchState(r, id), "utf8"));
  assert.ok(state.scope.includes(file));
  assert.ok(!state.widened?.includes(file));

  git(r.root, "checkout", "-q", "lanes/integration");
  assert.equal(scope.pop(), file);
  commitCatalog("revoke server path after review");
  git(r.root, "checkout", "-q", "main");
  const refs = batchRefs(r);
  const heads = batchHeads(r);
  const result = await r.cli(batchCommand);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /쓰기 범위를 벗어남/);
  assert.ok(result.out.includes(file), result.out);
  assert.ok(!existsSync(r.log), "revoked scope reached Cargo");
  assertBatchPreserved(r, refs, heads);
});

test("merge-batch leaves integration unchanged when a lane advances at publication", { skip }, async () => {
  const r = fresh();
  await prepareBatch(r);
  const before = r.tip();
  const refs = batchRefs(r);
  const heads = batchHeads(r);
  const laneRef = `refs/heads/lane/${batchIds[1]}`;
  const next = git(r.root, "commit-tree", `${heads[1]}^{tree}`, "-p", heads[1], "-m", "late lane commit");
  const wrapper = mkdtempSync(join(tmp, "publish "));
  writeFileSync(join(wrapper, "git"), `#!/bin/sh
export PATH="$BATCH_GIT_PATH"
case " $* " in
  *" update-ref "*" refs/heads/lanes/integration "*|*" update-ref --stdin -m harness: merge-batch "*)
    git -C "$BATCH_ROOT" update-ref "${laneRef}" "${next}" "${heads[1]}" </dev/null || exit 1
    ;;
esac
exec git "$@"
`, { mode: 0o755 });
  const result = await r.cli(batchCommand, {
    PATH: [wrapper, bin, process.env.PATH].join(delimiter),
    BATCH_GIT_PATH: process.env.PATH,
    BATCH_ROOT: r.root,
  });
  assert.equal(git(r.root, "rev-parse", laneRef), next, result.out);
  assert.equal(r.tip(), before, result.out);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /Batch publication failed/);
  assert.ok(result.out.includes(laneRef), result.out);
  assertBatchPreserved(r, refs.replace(`${laneRef} ${heads[1]}`, `${laneRef} ${next}`), [heads[0], next]);
});

test("merge-batch preserves both lanes and refs when the combined Cargo test fails", { skip }, async () => {
  const r = fresh();
  await prepareBatch(r);
  const refs = batchRefs(r);
  const heads = batchHeads(r);
  const result = await r.cli(batchCommand, { CARGO_FAKE_BATCH: "fail" });
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /FAIL rust/);
  assert.deepEqual(batchCargoLog(r).filter((line) => line.includes(" --workspace")),
    ["combined test --workspace --locked"]);
  assertBatchPreserved(r, refs, heads);
});

test("merge-batch preserves both lanes and refs when touched UI and mobile suites are unrun", { skip }, async () => {
  const r = fresh();
  const edits = [
    { ...batchEdits[0], file: "crates/rete-link/src/lib.rs" },
    { ...batchEdits[1], file: "crates/rete-link/src/wire.rs" },
  ];
  await prepareBatch(r, { edits });
  const refs = batchRefs(r);
  const heads = batchHeads(r);
  const result = await r.cli(batchCommand);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /미실행 client-ui\n\s+client\/node_modules 없음/);
  assert.match(result.out, /미실행 android\n\s+Android SDK 없음/);
  assertBatchPreserved(r, refs, heads, edits);
});

// 시험마다 저장소가 따로라 함께 돌려도 된다.
describe("parallel.mjs", { concurrency: 4 }, () => {
  for (const args of cases) each(...args);
});
