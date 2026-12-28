// 각 검사가 지금 트리에서 통과하고, 일부러 만든 위반을 잡는지 확인한다: node --test scripts/harness/harness.test.mjs
// 저장소를 임시 폴더에 복제해 현재 HEAD의 Rete 코드로 시험한다. 한자는 이 파일이 문자열 가드에 걸리지 않게 이스케이프로 적는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { CHECKS, python, quick, repoRoot, run } from "./checks.mjs";
import { canonical, collect, LIST, parse, problems, unlisted, unmapped } from "./issues.mjs";
import { managementSourcesPresent, SUITES, triggered } from "./verify.mjs";
import { DOC, MAP, writeIssues } from "./fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "rete harness ")); // 공백이 있는 경로에서도 돌아야 한다
const root = join(tmp, "repo");
const sh = (...args) => {
  const r = run("git", args, root);
  assert.equal(r.code, 0, r.err);
  return r.out.trim();
};
{
  const r = run("git", ["clone", "-q", "--no-tags", repoRoot(here), root], tmp);
  assert.equal(r.code, 0, r.err);
}
sh("checkout", "-q", "--detach", "HEAD");
assert.equal(sh("branch", "--show-current"), "");
mkdirSync(join(root, "scripts/harness"), { recursive: true });
writeIssues(root);
sh("add", "-A");
assert.equal(python(root, ["docs/prd/gen_inventory.py"]).code, 0);
sh("add", "-A");
sh("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qam", "snapshot");
const base = sh("rev-parse", "HEAD");
sh("update-ref", "refs/remotes/origin/main", base);
after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => reset());

const read = (f) => readFileSync(join(root, f), "utf8");
const reset = () => {
  sh("reset", "-q", "--hard", base);
  sh("clean", "-qfd");
};
const commit = (msg) => {
  sh("add", "-A");
  sh("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", msg);
};
const edit = (f, from, to) => {
  const s = read(f);
  assert.ok(s.includes(from), `${f}에 '${from}'이 없음`);
  writeFileSync(join(root, f), s.replace(from, () => to));
};
const add = (f, s) => {
  mkdirSync(dirname(join(root, f)), { recursive: true });
  appendFileSync(join(root, f), s);
};
const failing = () => Object.fromEntries(quick(root, base).filter((r) => r.fails.length).map((r) => [r.id, r.fails.join("\n")]));
/** 다른 검사가 함께 잡아도 되지만, 이 검사는 반드시 이 이유로 잡아야 한다. */
const caught = (id, pattern) => {
  const f = failing();
  assert.match(f[id] ?? "", pattern, JSON.stringify(f));
};
const passes = (id) => assert.equal(failing()[id], undefined);
const INVENTORY = "docs/prd/INVENTORY.md";
const APPENDIX = "docs/prd/PRD-2-protocol.md";
const HANDSHAKE = "crates/rete-proto/src/handshake.rs";

test("바뀐 것이 없으면 모두 통과한다", () => assert.deepEqual(failing(), {}));

test("gates: CI 검사가 잡는 위반을 이유와 함께 알린다", () => {
  add("docs/prd/PRD-1-module-foundation.md", "\n## 분리 후 동결 보완\n");
  edit(INVENTORY, "| `terminal` | Optional |", "| `terminal` | Core |");
  add("client/src/lib/new.txt", "label = '\u65B0\u589E\u6587\u5B57\u4E32\u6E2C\u8A66'\n");
  sh("add", "-A"); // 문자열 가드는 git이 추적하는 파일만 본다
  const out = failing().gates;
  for (const p of [/v5-consistency: [\s\S]*check41/, /inventory-generator: [\s\S]*코드와 다름/, /string-guard: [\s\S]*FAIL: 1 new/]) assert.match(out, p);
});

test("gates: 소유 모듈이 없는 새 variant와 기준선 변경을 잡는다", () => {
  edit("crates/rete-proto/src/session.rs", "pub enum HostMsg {", "pub enum HostMsg {\n    #[n(35)]\n    Orphan,");
  add("scripts/string_guard_baseline.tsv", "x\ty\t1\n");
  const out = failing().gates;
  assert.match(out, /Orphan/);
  assert.match(out, /baseline-immutability/);
});

test("gates: CI 검사를 목록에서 빼면 승인 없이는 통과하지 못한다", () => {
  const f = "scripts/ci/gates.py";
  const body = read(f);
  writeFileSync(join(root, f), body.replace(/    Gate\(\n        id="store-permissions",[\s\S]*?\n    \),\n/, ""));
  assert.notEqual(read(f), body);
  caught("gates", /store-permissions이\(가\) 목록에서 사라짐/);
  commit("drop\n\nApproved-Change: scripts/ci/");
  passes("gates");
});

test("wire: 부록 D와 다른 이름, 부록 D에 없는 번호를 잡고, 부록 D대로 더한 번호는 통과한다", () => {
  const row = "| 31 | `CapabilityUpdate` |";
  edit(INVENTORY, row, "| 31 | `Renamed` |");
  caught("wire", /31번은 PRD-2에서 CapabilityUpdate인데 코드는 Renamed/);
  reset();
  edit(INVENTORY, row, `| 35 | \`Surprise\` | x |\n${row}`);
  caught("wire", /35번 Surprise은\(는\) PRD-2에 없는 새 번호/);
  edit(APPENDIX, "| HostMsg | 34 | `ApprovalCancel` | control |", "| HostMsg | 34 | `ApprovalCancel` | control |\n| HostMsg | 35 | `Surprise` | control |");
  passes("wire");
});

test("wire: 기존 번호를 바꾸면 인벤토리를 다시 만들어도 잡는다", () => {
  edit("docs/prd/INVENTORY.md", "| 28 | `VirtualLayout` |", "| 27 | `VirtualLayout` |");
  assert.match(failing().wire, /HostMsg VirtualLayout의 번호가 28에서 27/);
});

test("wire: 부록 D의 배정을 고쳐 맞추면 잡고, 승인 기록이 있으면 통과한다", () => {
  edit(APPENDIX, "| HostMsg | 29 | `ModuleControl` |", "| HostMsg | 29 | `Renamed` |");
  caught("wire", /동결된 배정 HostMsg 29번 ModuleControl/);
  edit(INVENTORY, "| 29 | `ModuleControl` |", "| 29 | `Renamed` |");
  commit(`rename\n\nApproved-Change: ${APPENDIX}#부록 D`);
  assert.doesNotMatch(failing().wire ?? "", /동결된 배정/);
});

test("wire: 기존 variant 삭제, 필드 번호 교체, PRD와 다른 Refusal 값을 잡고 append는 통과시킨다", () => {
  edit(INVENTORY, "| 22 | `HostMute` | `session.host-mute` |\n", "");
  caught("wire", /HostMsg 22번 HostMute이\(가\) 사라짐/);
  reset();
  edit(INVENTORY, "| 5 | `ModuleStandaloneUnavailable` |", "| 5 | `PolicyDenied` |");
  caught("wire", /Refusal 5번은 PRD-2에서 ModuleStandaloneUnavailable/);
  reset();
  edit(HANDSHAKE, "    #[cbor(n(1), with", "    #[cbor(n(9), with");
  caught("wire", /\.pake의 필드 번호가 1에서 9/);
  reset();
  edit(HANDSHAKE, "    #[n(0)]\n    pub pattern: Pattern,", "    #[n(9)]\n    pub added: Option<u8>,\n    #[n(0)]\n    pub pattern: Pattern,");
  passes("wire");
});

const wireCheck = CHECKS.find(({ id }) => id === "wire").run;
for (const [kind, file, from, to, error] of [
  ["CBOR", HANDSHAKE, "#[cbor(n(1), with", "#[cbor(n(9), with", /HandshakeInit\.pake의 필드 번호가 1에서 9/],
  ["ALPN", "crates/rete-proto/src/lib.rs", 'b"rete/1"', 'b"rete/2"', /ALPN의 동결된 값 b"rete\/1"/],
]) {
  test(`wire: ${kind} 원본 복사본이 기존 선언 변경이나 이동 후 충돌을 가리지 않는다`, () => {
    const copy = "crates/rete-proto/src/unused.rs";
    const moved = "crates/rete-proto/src/moved.rs";
    const original = read(file);
    const changed = original.replace(from, to);
    assert.notEqual(changed, original);
    const check = (sources) => wireCheck({
      root, base, files: [file, moved, copy],
      before: (f) => f === moved || f === copy ? "" : read(f),
      now: (f) => sources[f] ?? (f === file || f === moved || f === copy ? "" : read(f)),
    });
    assert.match(check({ [file]: changed, [copy]: original }).join("\n"), error);
    assert.deepEqual(check({ [file]: original, [copy]: changed }), []);
    assert.deepEqual(check({ [moved]: original }), []);
    assert.match(check({ [moved]: changed, [copy]: original }).join("\n"), error);
  });
}

test("wire: Rete ALPN 값을 바꾸면 기존 리터럴이 남아 있어도 잡는다", () => {
  const lib = "crates/rete-proto/src/lib.rs";
  for (const [name, value] of [["ALPN", "rete/1"], ["DIRECT_ALPN", "rete-direct/1"]]) {
    reset();
    edit(lib, `b"${value}"`, `b"${value.replace("/1", "/2")}"`);
    add(lib, `\nconst UNUSED: &[u8] = b"${value}";\n`);
    caught("wire", new RegExp(`${name}의 동결된 값 b"${value}"`));
  }
});

test("wire: Rete 프로토콜 소스를 옮겨도 기존 필드 번호 변경을 잡는다", () => {
  const moved = "crates/rete-proto/src/moved_handshake.rs";
  const body = read(HANDSHAKE);
  add(moved, body);
  rmSync(join(root, HANDSHAKE));
  passes("wire");
  edit(moved, "    #[cbor(n(1), with", "    #[cbor(n(9), with");
  caught("wire", /moved_handshake\.rs: HandshakeInit\.pake의 필드 번호가 1에서 9/);
});

test("tests: 테스트를 이유 없이 끄거나 지우면 잡고, 옮기거나 이유를 적으면 통과한다", () => {
  const from = "crates/rete-proto/tests/envelope_spike.rs";
  const body = read(from);
  assert.match(body, /#\[test\]/);
  writeFileSync(join(root, from), body.replace("#[test]", ""));
  caught("tests", /줄어듦/);
  commit("drop\n\nTests-Removed: 다른 시험이 같은 것을 본다");
  passes("tests");
  reset();
  writeFileSync(join(root, from), body.replace("#[test]", "#[test]\n#[ignore]"));
  caught("tests", /이유 없이 끈 테스트가 1개/);
  writeFileSync(join(root, from), body.replace("#[test]", '#[test]\n#[ignore = "needs a GPU"]'));
  passes("tests");
  rmSync(join(root, from));
  writeFileSync(join(root, "crates/rete-proto/tests/moved.rs"), body);
  passes("tests");
});

// ── 이슈 목록 ─────────────────────────────────────────────────────

const change = (fn) => {
  const list = JSON.parse(read(LIST));
  fn(list.issues, list);
  writeFileSync(join(root, LIST), JSON.stringify(list, null, 2));
};

test("issues: 매핑 표와 이슈 문서에서 완료를 읽고, 조각과 GitHub 이슈를 하나의 표로 만든다", () => {
  const { issues } = parse(root);
  for (const id of ["M0-01", "M0-27", "E-06", "GH-32"]) assert.equal(issues.get(id).done, true, id);
  for (const id of ["M9-01", "M9-30"]) assert.equal(issues.get(id).done, false, id);
  assert.deepEqual(issues.get("M9-02").partial, ["M9-E03"]);
  assert.deepEqual(issues.get("M9-26").hard, ["M9-26a", "M9-26b", "M9-26c"]);
  assert.deepEqual(issues.get("M9-26c").hard, ["M9-26a"]);
  assert.equal(issues.get("GH-33").github, "33");
  assert.deepEqual(["m9-26A", "#33", "m2-e01", "e-05"].map(canonical), ["M9-26a", "GH-33", "M2-E01", "E-05"]);
  // 매핑 표만 고쳐도 끝난 것이고, 이슈 문서만 고치면 표를 고치라고 알린다.
  edit(MAP, "| M9-01 | M9-01 제목 | 미착수 |", "| M9-01 | M9-01 제목 | **완료** (abc) |");
  edit(DOC, "### M9-E04. M9-E04 제목\n\n- 상태: 미착수", "### M9-E04. M9-E04 제목\n\n- 상태: 완료");
  const after = parse(root).issues;
  assert.equal(after.get("M9-01").done, true);
  assert.deepEqual(unmapped(after), ["M9-E04"]);
  caught("issues", /M9-E04: '상태' 행은 완료인데 수용 기준이 0\/2/);
  // 끝나지 않았다는 뜻의 상태를 완료로 읽으면 막힌 이슈가 열린다.
  for (const s of ["미완료", "부분 완료", "완료 대기", "열림(구현 완료, 결정 대기)", "완료(결정 대기)", "미착수·완료 아님"]) {
    reset();
    edit(MAP, "| M9-01 | M9-01 제목 | 미착수 |", `| M9-01 | M9-01 제목 | ${s} |`);
    assert.equal(parse(root).issues.get("M9-01").done, false, s);
  }
});

test("verify: 바뀐 파일이 그 파일을 쓰는 테스트 묶음을 모두 고른다", () => {
  const platforms = ["rust", "web", "client-ui", "client-rust", "android", "ios"];
  const cases = {
    "docs/prd/M2-issues.md": ["python"],
    "scripts/ci/check_identity_single_source.py": ["ci-gates", "python", "scripts"],
    "scripts/string_guard.py": ["python"],
    "crates/rete-module/scripts/m0_17_harness.py": ["python", "rust"],
    "client/build-identity.json": ["python", "scripts", ...platforms],
    "scripts/mobile/white-label-config.mjs": ["scripts", "web", "android", "ios"],
    "crates/rete-proto/src/lib.rs": ["link-wire-only", ...platforms],
    "server/src/main.rs": ["rust"],
    "scripts/harness/verify.mjs": ["harness"],
  };
  for (const [file, want] of Object.entries(cases)) for (const name of want) assert.ok(triggered([file]).includes(name), `${file} → ${name}`);
  for (const file of ["scripts/harness/issues.json", "CLAUDE.md"]) assert.deepEqual(triggered([file]), [], file);
  // CI가 돌리는 cargo 명령과 같은 명령이어야 한다.
  const ci = readFileSync(join(repoRoot(here), ".github/workflows/ci.yml"), "utf8");
  for (const [name, , , cmd] of SUITES) if (cmd[0] === "cargo") assert.ok(ci.split("\n").some((l) => /cargo test/.test(l) && cmd.every((a) => l.includes(a))), name);
  assert.ok(SUITES.find(([name]) => name === "android")[3].includes("-Prete.abis=x86_64"));
});

test("verify: 변경 경로에 맞는 관리 묶음만 고른다", () => {
  const both = ["management-console", "management-server"];
  const consoleOnly = ["management-console"];
  const cases = {
    "integration/management/server.mjs": both,
    "integration/management/registry/example.test.mjs": both,
    "client/package.json": both,
    "client/package-lock.json": consoleOnly,
    "client/management/example.ts": consoleOnly,
    "client/src/components/management/example.tsx": consoleOnly,
    "client/tests/management/example.test.ts": consoleOnly,
    "client/tests/example.test.ts": [],
    "scripts/harness/verify.mjs": [],
    "docs/prd/PRD-164-m2-validation.md": [],
  };
  for (const [file, expected] of Object.entries(cases)) {
    assert.deepEqual(triggered([file]).filter((name) => both.includes(name)).sort(), expected, file);
  }
});

const managementCases = [
  ["management-server", ".", ["integration/management/*.test.mjs", "integration/management/registry/*.test.mjs"], "integration/management"],
  ["management-console", "client", ["tests/management/*.test.ts", "management/*.test.ts"], "client"],
];

test("verify: CI 관리 job의 환경과 실행 명령이 하네스와 일치한다", () => {
  const ci = readFileSync(join(repoRoot(here), ".github/workflows/ci.yml"), "utf8");
  // 이 워크플로의 블록 들여쓰기로 job과 step 경계를 구분한다.
  const jobs = ci.match(/^jobs:[^\n]*\n((?:^[ \t#][^\n]*\n?|^\n)*)/m)?.[1];
  assert.ok(jobs, "CI jobs");
  const job = jobs.split(/^  (?=\S)/m).find((block) => /^management-tests:[ \t]*\n/.test(block));
  assert.ok(job, "management-tests job");
  assert.doesNotMatch(job, /^    (?:defaults|continue-on-error|if):/m);

  const stepList = job.split(/^    steps:\s*\n/m)[1];
  assert.ok(stepList, "management-tests steps");
  const steps = stepList.split(/^      - /m).slice(1);
  const nodeSetup = steps.findIndex((step) => /^(?:uses:|        uses:) actions\/setup-node@v6\s*$/m.test(step));
  assert.notEqual(nodeSetup, -1, "management-tests setup-node@v6");
  assert.match(steps[nodeSetup], /^          node-version: (?:26|"26"|'26')\s*$/m);

  const runs = steps.map((step) => {
    const dir = step.match(/^        working-directory: (\S+)\s*$/m)?.[1] ?? ".";
    const command = step.match(/^(?:run:|        run:) ([^\n]*)\n?/m);
    if (!command) return { dir, run: "", step };
    const body = /^\|[-+]?$/.test(command[1])
      ? step.slice(command.index + command[0].length).match(/^(?: {10}[^\n]*(?:\n|$)|\n)*/)[0].trim()
      : command[1].trim();
    return { dir, run: body, step };
  });
  function requireRun(dir, matches, label) {
    const index = runs.findIndex((entry) => entry.dir === dir && matches(entry.run));
    assert.notEqual(index, -1, label);
    assert.doesNotMatch(runs[index].step, /^(?:        )?(?:if|continue-on-error):/m, label);
    return index;
  }

  const openssl = requireRun(".", (run) => run === "openssl version", "OpenSSL");
  const install = (dir) => requireRun(dir, (run) => run === "npm ci --no-audit --no-fund", `npm ci (${dir})`);
  const clientInstall = install("client");
  const serverInstall = install("integration/management");
  const typecheck = requireRun("client", (run) => run === "npm run typecheck", "client typecheck");
  assert.ok(nodeSetup < clientInstall && nodeSetup < serverInstall && clientInstall < typecheck);

  const preflight = requireRun(".", (run) =>
    /^node\s+--input-type=module\s+-e\s+['"]/.test(run) &&
    /\bimport\s*\{\s*managementSourcesPresent\s*\}\s*from\s*['"]\.\/scripts\/harness\/verify\.mjs['"]/.test(run),
    "managementSourcesPresent preflight");
  assert.ok(nodeSetup < preflight);
  const sourceCheck = runs[preflight].run;
  const suiteLoop = sourceCheck.match(/for\s*\(const (\w+) of \[([^\]]*)\]\)\s*\{/);
  assert.ok(suiteLoop, "preflight suite loop");
  const [, suiteVariable, suiteNames] = suiteLoop;
  assert.deepEqual(suiteNames.split(",").map((name) => name.trim()), managementCases.map(([name]) => JSON.stringify(name)));
  const missingSource = sourceCheck.match(/if\s*\(!managementSourcesPresent\(process\.cwd\(\),\s*(\w+)\)\)\s*\{([\s\S]*?)^\s*\}/m);
  assert.ok(missingSource, "preflight missing-source check");
  assert.equal(missingSource[1], suiteVariable);
  assert.match(missingSource[2], /\bprocess\.(?:exitCode\s*=\s*1\b|exit\(1\))/);

  for (const [name] of managementCases) {
    const [, , dir, [node, flag, ...globs]] = SUITES.find(([suite]) => suite === name);
    const quote = (glob, mark) => `${mark}${glob}${mark}`;
    const suiteStep = requireRun(dir, (run) => {
      const [executable, option, ...args] = run.split(/\s+/);
      return executable === node && option === flag && args.length === globs.length &&
        globs.every((glob, index) => args[index] === quote(glob, '"') || args[index] === quote(glob, "'"));
    }, name);
    assert.ok(Math.max(openssl, clientInstall, serverInstall, typecheck, preflight) < suiteStep, name);
  }
});

for (const [name, cwd, globs, dependencyDir] of managementCases) {
  test(`verify: ${name} 명령과 의존성 누락 안내`, (t) => {
    const fixture = mkdtempSync(join(tmp, "management-deps-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const [, , dir, command, blocked, extra] = SUITES.find(([suite]) => suite === name);
    assert.equal(dir, cwd);
    assert.deepEqual(command, ["node", "--test", ...globs]);
    assert.equal(extra, undefined);
    const reason = blocked(fixture);
    assert.match(reason, /npm ci/);
    assert.ok(reason.includes(dependencyDir), reason);
  });

  test(`verify: ${name}의 두 glob 모두 일반 파일이 필요하다`, (t) => {
    const fixture = mkdtempSync(join(tmp, "management-sources-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const [first, second] = globs.map((glob) => join(fixture, cwd, glob.replace("*", "example")));
    mkdirSync(dirname(first), { recursive: true });
    mkdirSync(dirname(second), { recursive: true });
    writeFileSync(second, "");
    assert.equal(managementSourcesPresent(fixture, name), false, "첫 glob 누락");
    writeFileSync(first, "");
    assert.equal(managementSourcesPresent(fixture, name), true);
    rmSync(second);
    assert.equal(managementSourcesPresent(fixture, name), false, "둘째 glob 누락");
    mkdirSync(second);
    assert.equal(managementSourcesPresent(fixture, name), false, "이름만 일치하는 디렉터리");
  });
}

test("verify: OpenSSL CLI 부재 시 관리 서버 검사를 막는다", (t) => {
  const fixture = mkdtempSync(join(tmp, "management-openssl-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(join(fixture, "integration/management/node_modules"), { recursive: true });
  mkdirSync(join(fixture, "client/node_modules"), { recursive: true });
  const emptyPath = join(fixture, "bin");
  mkdirSync(emptyPath);
  const [, , , , blocked] = SUITES.find(([name]) => name === "management-server");
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyPath;
    assert.equal(spawnSync("openssl", ["version"]).error?.code, "ENOENT");
    assert.match(blocked(fixture), /openssl/i);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("tests: 이름을 바꿔 돌지 않게 된 파이썬 테스트를 잡는다", () => {
  const f = "scripts/ci/test_ci_gates.py";
  writeFileSync(join(root, f), read(f).replace("def test_", "def off_"));
  caught("tests", /줄어듦/);
});

test("issues: 문서와 목록이 어긋나면 잡고, 원래 있던 어긋남은 세지 않는다", () => {
  const cases = [
    [(i) => delete i["M9-02"].hard, /M9-02: 의존 행의 M9-01이\(가\)/],
    [(i) => (i["M9-26"].hard = { 문서: ["M9-01"] }), /M9-26: M9-01을\(를\) "문서"의 의존이라고 적었지만/],
    [(i) => (i["M9-01"].scope = { 문서: ["crates/rete-link/"] }), /M9-01: crates\/rete-link\/을\(를\) "문서"의 범위라고/],
    [(i) => (i["M9-26"].blocked = { 문서: ["x"] }), /M9-26: 상태 행에 차단이 없는데/],
    [(i) => (i["M9-26"].hard = { 추정: ["M9-77"] }), /없는 이슈 M9-77/],
    [(i) => (i["M9-01"].hard = { 추정: ["M9-24"] }), /순환 의존/],
    [(i) => (i["M9-26"].scope = { 추정: ["../x"] }), /쓸 수 없는 경로/],
    [(i) => (i["M9-26"].scope = { 추정: [`${APPENDIX}#부록 Z`] }), /'부록 Z' 절이 없음/],
    [(i) => delete i["M9-26"], /M9-26: .*배정할 수 없음/],
  ];
  for (const [fn, pattern] of cases) {
    change(fn);
    caught("issues", pattern);
    reset();
  }
  change((i) => delete i["M9-26"]);
  commit("already wrong");
  const at = sh("rev-parse", "HEAD");
  add("docs/prd/M9-result.md", "x\n");
  assert.deepEqual(quick(root, at).find((r) => r.id === "issues").fails, []);
  assert.deepEqual(unlisted(parse(root).issues), ["M9-26"]);
});

test("issues: 지금 저장소의 목록이 지금 문서와 맞는다", () => {
  const top = repoRoot(here);
  assert.deepEqual(problems(parse(top)), []);
  assert.throws(() => collect([], () => ""), /이슈를 찾지 못함/);
});

const hook = (input) => {
  const r = spawnSync(process.execPath, [join(here, "stop-hook.mjs")], { input, cwd: tmp, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};

test("훅: 위반이 있으면 한 번만 막고, 없으면 조용하다", () => {
  assert.equal(hook(JSON.stringify({ cwd: root, stop_hook_active: false })), null);
  edit(HANDSHAKE, "    #[cbor(n(1), with", "    #[cbor(n(9), with");
  const out = hook(JSON.stringify({ cwd: join(root, "client"), stop_hook_active: false }));
  assert.equal(out.decision, "block");
  assert.match(out.reason, /FAIL wire[\s\S]*HandshakeInit\.pake/);
  assert.equal(hook(JSON.stringify({ cwd: root, stop_hook_active: true })), null);
});

test("훅: 입력이 깨졌거나 git 저장소가 아니면 막지 않고 알린다", () => {
  sh("rm", "-q", "scripts/ci/run_gates.py");
  assert.equal(hook(JSON.stringify({ cwd: root })), null, "다른 저장소에서는 조용해야 한다");
  for (const input of ["not json", JSON.stringify({ cwd: tmp })]) {
    const out = hook(input);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /돌리지 못했습니다/);
  }
});

test("파일 이름에 셸 문자가 있어도 명령으로 실행되지 않는다", { skip: process.platform === "win32" }, () => {
  add("client/src/$(touch pwned);`touch pwned2`\n.rs", "#[test]\n#[ignore]\nfn example() {}\n");
  caught("tests", /이유 없이 끈 테스트가 1개/);
  assert.equal(run("git", ["status", "--porcelain", "-z"], root).out.split("\0").filter(Boolean).length, 1);
});
