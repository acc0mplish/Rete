// PRD 규칙 중 컴파일 없이 몇 초 안에 판정할 수 있는 것만 모은 검사. verify.mjs와 stop-hook.mjs가 함께 쓴다.
// 규칙의 원본은 각 검사의 rule에 적은 절이다. 규칙이 바뀌면 PRD를 먼저 고치고 여기를 맞춘다.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, CMP_DOC, ISSUE_DOC, LIST, MAP_DOC, problems } from "./issues.mjs";
import * as scopes from "./scopes.mjs";

/** 셸을 거치지 않고 실행한다. 파일 이름에 무엇이 들어 있어도 명령으로 해석되지 않는다. */
export function run(cmd, args, cwd, opts = {}) {
  // git 출력은 문구로 판단하는 곳이 있어 언어를 고정한다.
  if (cmd === "git") opts = { ...opts, env: { ...process.env, LC_ALL: "C" } };
  const r = spawnSync(cmd, args, { cwd, maxBuffer: 1 << 28, ...opts });
  return { code: r.status, error: r.error, out: r.stdout?.toString() ?? "", err: r.stderr?.toString() ?? "", raw: r.stdout };
}

export function git(root, ...args) {
  const r = run("git", ["-c", "core.quotepath=off", ...args], root);
  if (r.error || r.code !== 0) throw new Error(`git ${args[0]} 실패: ${(r.error?.message ?? r.err).trim()}`);
  return r.out;
}

export function repoRoot(cwd) {
  return git(cwd, "rev-parse", "--show-toplevel").trim();
}

/** 병렬 작업을 모으는 브랜치. parallel.mjs가 만든다. */
export const INTEGRATION = "lanes/integration";

/** 사용자가 승인한 동결 절 변경을 남기는 커밋 트레일러. 값은 "문서 경로#절"이다. */
export const APPROVED = "Approved-Change";
/** 테스트를 지운 이유를 남기는 커밋 트레일러. */
export const REMOVED = "Tests-Removed";

/** 기준 커밋 이후 커밋들에 적힌 트레일러 값. */
export const trailers = (root, base, key) => git(root, "log", `--format=%(trailers:key=${key},valueonly)`, `${base}..HEAD`).split("\n").map((l) => l.trim()).filter(Boolean);

/** 비교 기준 커밋: 지정한 값, 없으면 병렬 작업 폴더에서는 통합 브랜치, 그 밖에는 origin/main과 갈라진 지점. */
export function baseCommit(root, wanted) {
  if (wanted) return git(root, "rev-parse", "--verify", "--end-of-options", `${wanted}^{commit}`).trim();
  const lane = /^lane\//.test(run("git", ["symbolic-ref", "--short", "-q", "HEAD"], root).out);
  const r = run("git", ["merge-base", "HEAD", lane ? `refs/heads/${INTEGRATION}` : "origin/main"], root);
  if (r.code === 0) return r.out.trim();
  throw new Error("origin/main과 갈라진 지점을 찾지 못함. git fetch origin main을 하거나 --base <커밋>을 줄 것");
}

/** 기준 커밋 이후 바뀐 파일. 커밋한 것, 안 한 것, 새 파일을 모두 포함한다. */
export function changedFiles(root, base) {
  const list = (s) => s.split("\0").filter(Boolean);
  const tracked = list(git(root, "diff", "--name-only", "--no-renames", "-z", base, "--"));
  const fresh = list(git(root, "ls-files", "--others", "--exclude-standard", "-z"));
  return [...new Set([...tracked, ...fresh])].sort();
}

const isText = (buf) => !buf.subarray(0, 8000).includes(0);

export function now(root, path) {
  const p = join(root, path);
  if (!existsSync(p) || !lstatSync(p).isFile()) return "";
  const buf = readFileSync(p);
  return isText(buf) ? buf.toString("utf8").replaceAll("\r\n", "\n") : "";
}

/** 기준 커밋의 파일 내용을 git 한 번으로 모두 읽는다. 파일마다 git을 띄우면 대량 이동에서 훅이 제한 시간을 넘긴다. */
export function snapshot(root, base, paths) {
  const out = new Map();
  const put = (path, buf) => out.set(path, isText(buf) ? buf.toString("utf8").replaceAll("\r\n", "\n") : "");
  const plain = paths.filter((p) => !p.includes("\n"));
  const r = run("git", ["cat-file", "--batch"], root, { input: plain.map((p) => `${base}:${p}\n`).join("") });
  if (r.error || r.code !== 0) throw new Error(`git cat-file 실패: ${(r.error?.message ?? r.err).trim()}`);
  let at = 0;
  for (const path of plain) {
    const end = r.raw.indexOf(10, at);
    const [, type, size] = r.raw.toString("utf8", at, end).match(/ (blob|tree|commit) (\d+)$/) ?? [];
    at = end + 1;
    if (!type) continue; // 기준 커밋에 없는 파일
    if (type === "blob") put(path, r.raw.subarray(at, at + Number(size)));
    at += Number(size) + 1;
  }
  for (const path of paths.filter((p) => p.includes("\n"))) {
    const one = run("git", ["show", `${base}:${path}`], root);
    if (one.code === 0) put(path, one.raw);
  }
  return (path) => out.get(path) ?? "";
}

let found;
/** python3이 없는 Windows에서는 py -3, python 순서로 찾는다. */
export function pythonCommand(root) {
  for (const cmd of found ? [] : [["python3"], ["py", "-3"], ["python"]]) {
    // Windows의 python3 별칭은 실행은 되지만 0이 아닌 코드로 끝난다.
    if (run(cmd[0], [...cmd.slice(1), "-c", "import sys; sys.exit(sys.version_info < (3, 10))"], root).code !== 0) continue;
    found = cmd;
    break;
  }
  if (!found) throw new Error("Python 3.10 이상을 찾지 못함");
  return found;
}
export function python(root, args) {
  const [cmd, ...pre] = pythonCommand(root);
  const r = run(cmd, [...pre, ...args], root, { env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } });
  if (r.error) throw r.error;
  return r;
}

/** 규칙 검사로 매번 돌리지 않는 CI 검사. 앞의 둘은 verify.mjs --test가 돌리고, ci-budget은 CI 실행 시간을 재는 것이라 여기서는 뜻이 없다. */
export const SLOW_GATES = ["profile-matrix", "sbom"];
const CI_ONLY = ["ci-budget"];
const GATES = "scripts/ci/run_gates.py";

/** 저장소의 CI 검사(scripts/ci)를 그대로 돌린다. 여기에 같은 검사를 다시 만들지 않는다. 새 검사는 gates.py에 더하면 저절로 돈다. */
function gates({ root, base, before }) {
  const listed = python(root, [GATES, "--list"]);
  const ids = [...listed.out.matchAll(/^([a-z0-9-]+)\t/gm)].map((m) => m[1]).filter((id) => ![...SLOW_GATES, ...CI_ONLY].includes(id));
  if (listed.code !== 0 || !ids.length) throw new Error(`${GATES} --list 실패: ${(listed.err || listed.out).trim()}`);
  const gone = [...before("scripts/ci/gates.py").matchAll(/\bid="([a-z0-9-]+)"/g)].map((m) => m[1]).filter((id) => !listed.out.includes(`${id}\t`));
  if (gone.length && !trailers(root, base, APPROVED).includes("scripts/ci/")) return [`CI 검사 ${gone.join(", ")}이(가) 목록에서 사라짐. 사용자가 승인한 변경이면 커밋 메시지 끝에 "${APPROVED}: scripts/ci/"를 적을 것`];
  const dir = mkdtempSync(join(tmpdir(), "rete-gates-"));
  try {
    const json = join(dir, "report.json");
    const r = python(root, [GATES, "--root", ".", "--baseline-ref", base, "--out-dir", dir, "--json-out", json, ...ids.flatMap((id) => ["--gate", id])]);
    if (!existsSync(json)) throw new Error((r.err || r.out).trim().split("\n").slice(-5).join("\n"));
    const { reports } = JSON.parse(readFileSync(json, "utf8"));
    const out = reports.filter((g) => !g.passed).flatMap((g) => {
      const step = g.steps.find((s) => !s.passed) ?? { stdout: "", stderr: "", problems: [] };
      const lines = `${step.stdout}\n${step.stderr}`.split(/\r?\n/).filter((l) => l.trim());
      return [`${g.id}: ${g.title}`, ...(lines.length ? lines.slice(-12) : step.problems).map((l) => `  ${l.slice(0, 300)}`)];
    });
    // 결과 파일의 모양이 바뀌어도 실패를 통과로 읽지 않는다.
    return out.length || r.code === 0 ? out : [`${GATES}가 종료 코드 ${r.code}로 끝남`, r.out.trim().slice(-500)];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** INVENTORY.md의 번호표를 {HostMsg: Map(번호 → 이름)}으로 읽는다. */
function inventory(text) {
  const out = {};
  for (const part of text.split(/^### /m).slice(1)) {
    const rows = [...part.matchAll(/^\| (\d+) \| `(\w+)` \|/gm)].map((m) => [Number(m[1]), m[2]]);
    if (rows.length) out[part.match(/^\S+/)[0]] = new Map(rows);
  }
  return out;
}

/** PRD-2가 배정한 번호: 부록 D의 variant와 8장의 Refusal. */
function assigned(prd) {
  const out = { HostMsg: new Map(), ControllerMsg: new Map(), Refusal: new Map() };
  const appendix = prd.split(/^## 부록 D/m)[1]?.split(/^## /m)[0] ?? "";
  for (const [, table, n, name] of appendix.matchAll(/^\| (HostMsg|ControllerMsg) \| (\d+) \| `(\w+)` \|/gm)) out[table].set(Number(n), name);
  const refusal = prd.split(/^\| SessionMode \| wire 값 \| Refusal/m)[1]?.split("\n\n")[0] ?? "";
  for (const [, name, n] of refusal.matchAll(/^\|[^|]*\|[^|]*\| (\w+) \| (\d+)\b/gm)) out.Refusal.set(Number(n), name);
  return out;
}

/** 구조체 필드의 CBOR 번호를 "구조체.필드 → 번호"로 읽는다. */
function fields(rust) {
  const out = new Map();
  for (const [, name, body] of rust.replace(/\/\/[^\n]*/g, "").matchAll(/\bstruct (\w+)[^{;(]*\{([\s\S]*?)\n\}/g)) {
    for (const m of body.matchAll(/\bn\((\d+)\)[^\n]*\]\s*(?:#\[[^\n]*\]\s*)*(?:pub(?:\([^)]*\))? )?(\w+)\s*:/g)) out.set(`${name}.${m[2]}`, Number(m[1]));
  }
  return out;
}

function wire({ root, base, files, now, before }) {
  const out = [];
  const inv = "docs/prd/INVENTORY.md";
  const cur = inventory(now(inv));
  const old = inventory(before(inv));
  if (!cur.HostMsg || !cur.ControllerMsg) return [`${inv}에서 HostMsg·ControllerMsg 번호표를 읽지 못함`];
  for (const [table, rows] of Object.entries(old)) {
    const byName = new Map([...(cur[table] ?? [])].map(([n, name]) => [name, n]));
    for (const [n, name] of rows) {
      const got = cur[table]?.get(n);
      if (got && got !== name) out.push(`${table} ${n}번이 ${name}에서 ${got}(으)로 바뀜. 번호는 재사용하지 않는다`);
      if (byName.has(name) && byName.get(name) !== n) out.push(`${table} ${name}의 번호가 ${n}에서 ${byName.get(name)}(으)로 바뀜`);
      if (!byName.has(name) && !got) out.push(`${table} ${n}번 ${name}이(가) 사라짐. 기존 variant는 유지한다(PRD-1 0장 4항)`);
    }
  }

  const prd = "docs/prd/PRD-2-protocol.md";
  const plan = assigned(now(prd));
  const approved = trailers(root, base, APPROVED);
  for (const [table, rows] of Object.entries(assigned(before(prd)))) {
    const section = `${prd}#${table === "Refusal" ? "8" : "부록 D"}`;
    if (approved.includes(section)) continue;
    for (const [n, name] of rows) {
      if (plan[table].get(n) !== name) out.push(`PRD-2의 동결된 배정 ${table} ${n}번 ${name}이(가) 바뀌거나 사라짐. 사용자 승인이 필요하다. 승인받았으면 커밋 메시지 끝에 "${APPROVED}: ${section}"을 적는다`);
    }
  }
  for (const [table, rows] of Object.entries(plan)) {
    if (!rows.size) out.push(`PRD-2에서 ${table} 배정표를 읽지 못함`);
    for (const [n, name] of cur[table] ?? []) {
      if (rows.has(n) && rows.get(n) !== name) out.push(`${table} ${n}번은 PRD-2에서 ${rows.get(n)}인데 코드는 ${name}`);
      if (!rows.has(n) && [...rows.values()].includes(name)) out.push(`${table} ${name}의 번호 ${n}이(가) PRD-2와 다름`);
      if (!rows.has(n) && !old[table]?.has(n)) out.push(`${table} ${n}번 ${name}은(는) PRD-2에 없는 새 번호`);
    }
  }

  // 두 이름의 wire 문자열을 검사한다. 예전 체크아웃도 검사할 수 있어야 한다.
  const literal = /b"((?:airhand|rete)[^"]*)"/g;
  const src = files.filter((f) => /^crates\/[^/]+\/src\/.*\.rs$/.test(f));
  const kept = new Set(src.flatMap((f) => [...now(f).matchAll(literal)].map((m) => m[1])));
  for (const f of src) {
    for (const [, s] of before(f).matchAll(literal)) if (!kept.has(s)) out.push(`${f}: 동결된 wire 문자열 b"${s}"이(가) 사라짐`);
    const proto = f.match(/^crates\/(airhand|rete)-proto\//);
    if (!proto) continue;
    const after = fields(now(f));
    const previousPath = f.replace(proto[0], proto[1] === "airhand" ? "crates/rete-proto/" : "crates/airhand-proto/");
    for (const [name, n] of fields(before(f) || before(previousPath))) if (after.has(name) && after.get(name) !== n) out.push(`${f}: ${name}의 필드 번호가 ${n}에서 ${after.get(name)}(으)로 바뀜. append만 허용한다(PRD-2 8장)`);
  }
  return [...new Set(out)];
}

/** Cargo 작업 공간에 개명이 반영되기 전의 체크아웃에만 적용한다. */
function names({ files, now, before }) {
  if (/^\s*"crates\/rete-proto"\s*,?\s*$/m.test(now("Cargo.toml"))) return [];
  const id = /(?<![\w/])rete(?:[-_./][a-z0-9]|[A-Z]|::|;|"|')|\bRETE_[A-Z]|\bRete[A-Z]\w/;
  const text = (l) => !/^\s*(\/\/|\/\*|\*|#(?!\[)|<!--)/.test(l) && /(?<!acc0mplish\/)\bRete\b/.test(l);
  const out = [];
  for (const f of files.filter((p) => !/^(docs|scripts\/harness|\.claude)\/|\.md$/.test(p))) {
    if (/(^|\/)rete[-_.][^/]*(\/|$)/.test(f)) out.push(`${f}: 경로 이름`);
    const had = new Set(before(f).split("\n"));
    now(f).split("\n").forEach((l, i) => {
      if (!had.has(l) && (id.test(l) || text(l))) out.push(`${f}:${i + 1}: ${l.trim().slice(0, 100)}`);
    });
  }
  return out;
}

/** 이슈 문서·매핑 표·목록이 서로 맞는지 본다. 기준 커밋에 이미 있던 문제는 이 변경의 탓이 아니므로 세지 않는다(plan이 알린다). */
function issueList({ paths, now, before }) {
  const all = (read) => {
    const got = collect(paths, read);
    return [...problems(got), ...scopes.problems(got.issues, read)];
  };
  const old = before(LIST) ? new Set(all(before)) : new Set();
  return all(now).filter((p) => !old.has(p));
}

// 언어별 [테스트 정의, 이유 없이 끈 테스트]
const TESTS = [
  [/\.rs$/, /#\[(?:\w+::)*test(?:\([^\]]*\))?\]/g, /#\[ignore\]/g],
  [/\.(?:ts|tsx|js|mjs)$/, /^\s*(?:test|it)(?:\.\w+)?\(/gm, /^\s*(?:test|it|describe)\.(?:skip|only|todo)\(/gm],
  [/\.(?:kt|java)$/, /@Test\b/g, /@(?:Ignore|Disabled)\b(?!\s*\()/g],
  [/\.py$/, /^\s*(?:async )?def test_\w*\(/gm, /@(?:unittest\.)?skip\(\s*(?:""|'')?\s*\)/g],
  [/\.swift$/, /\bfunc test\w*\(/g, /\bXCTSkip\(\s*\)/g],
];

/** 통과시키려고 테스트를 끄거나 지운 것을 잡는다. 옮긴 테스트는 바뀐 파일끼리 상쇄된다. */
function kept({ root, base, files, now, before }) {
  const out = [];
  let [had, has] = [0, 0];
  for (const f of files) {
    const [, def, off] = TESTS.find(([ext]) => ext.test(f)) ?? [];
    if (!def) continue;
    const [a, b] = [before(f), now(f)];
    had += a.match(def)?.length ?? 0;
    has += b.match(def)?.length ?? 0;
    const [x, y] = [a, b].map((s) => s.match(off)?.length ?? 0);
    if (y > x) out.push(`${f}: 이유 없이 끈 테스트가 ${y - x}개 늘어남. #[ignore = "이유"]처럼 이유를 적을 것`);
  }
  if (has < had && !trailers(root, base, REMOVED).length) out.push(`바뀐 파일의 테스트가 ${had}개에서 ${has}개로 줄어듦. 지운 것이 맞으면 커밋 메시지 끝에 "${REMOVED}: 이유"를 적을 것`);
  return out;
}

export const CHECKS = [
  { id: "gates", rule: "docs/ci/CI_GATES.md: CI와 같은 검사(PRD 정합, 인벤토리, 매니페스트, 문자열)", run: gates },
  { id: "issues", rule: `${LIST}: 의존과 쓰기 범위가 이슈 문서와 맞음`, run: issueList },
  { id: "wire", rule: "PRD-2 8장·부록 D 번호와 필드 순서, PRD-1 0장 1항 wire 문자열 동결", run: wire },
  { id: "names", rule: "PRD-1 0장 1항: 개명 전 작업 공간에서 Rete 식별자 사용 금지", run: names },
  { id: "tests", rule: "하네스 규칙: 테스트를 이유 없이 끄거나 지우지 않음", run: kept },
];

/** 모든 검사를 돌린다. 검사 자체가 실행되지 못한 것도 실패로 센다. */
export function quick(root, base) {
  const files = changedFiles(root, base);
  const cache = new Map();
  const read = (path) => cache.get(path) ?? cache.set(path, now(root, path)).get(path);
  // 목록이 가리키는 절까지 기준 커밋에서 읽어야 하므로 docs/prd는 통째로 읽는다.
  const paths = [...new Set([...git(root, "ls-tree", "-r", "--name-only", "-z", base, "--", "docs/prd").split("\0"), ...git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "docs/prd").split("\0")])].filter(Boolean);
  const before = snapshot(root, base, [...new Set([...files, ...paths, LIST])]);
  const ctx = { root, base, files, paths: paths.filter((p) => ISSUE_DOC.test(p) || MAP_DOC.test(p) || CMP_DOC.test(p)), now: read, before };
  return CHECKS.map(({ id, rule, run: check }) => {
    try {
      return { id, rule, fails: check(ctx) };
    } catch (e) {
      return { id, rule, fails: [`검사를 실행하지 못함: ${e.message}`] };
    }
  });
}

export function report(results, limit = 10) {
  return results.filter((r) => r.fails.length).map((r) => {
    const more = r.fails.length > limit ? `\n  … 외 ${r.fails.length - limit}건` : "";
    return `FAIL ${r.id} (${r.rule})\n${r.fails.slice(0, limit).map((f) => `  ${f}`).join("\n")}${more}`;
  }).join("\n");
}
