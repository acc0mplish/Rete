#!/usr/bin/env node
// Rete 개발 검증의 단일 진입점. 저장소 어디서 실행해도 된다.
//
//   node scripts/harness/verify.mjs                 PRD 규칙 검사 (컴파일 없음)
//   node scripts/harness/verify.mjs --test          위 검사 + 바뀐 파일에 걸리는 테스트
//   node scripts/harness/verify.mjs --all           위 검사 + 이 OS에서 돌 수 있는 테스트 전부
//   --base <커밋>       비교 기준 (기본: origin/main과 갈라진 지점)
//   --root <폴더>       이 스크립트가 든 저장소 대신 검사할 폴더
//   --evidence <파일>   어느 커밋에서 무엇이 돌았는지 JSON으로 남긴다
//
// 테스트 명령의 원본은 .github/workflows/ci.yml과 docs/development.md다. 돌리지 못한 테스트는 통과로 세지 않고 "미실행"으로, 네트워크나 디스크처럼
// 코드 밖의 이유로 멈춘 것은 "환경 문제"로 적는다. 종료 코드가 0이어도 돈 테스트가 0개면 실패다.
// 종료 코드: 0 모두 통과, 1 실패, 2 실행 불가, 3 실패는 없지만 미실행이 있음, 4 실패는 없지만 환경 문제가 있음.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { baseCommit, changedFiles, git, now, quick, repoRoot, report, SLOW_GATES, pythonCommand } from "./checks.mjs";

const win = process.platform === "win32";
const mac = process.platform === "darwin";
const PROTO = /^crates\/|^Cargo\.(toml|lock)$/;

const CODE = /^(?!docs\/|\.claude\/).*\.(rs|ts|tsx|js|mjs|cjs|kt|kts|java|swift|py|sh|ps1|c|cc|cpp|h)$/;

const tracked = (root, re) => git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((f) => re.test(f) && existsSync(join(root, f)));
const scriptTests = (root) => tracked(root, /^(?:\.github\/)?scripts\/(?!harness\/).*\.test\.mjs$/);
const PY = /^(?:docs\/(?:prd|ci)\/|scripts\/(?!harness\/|mobile\/)|crates\/rete-module\/(?:scripts|seeds)\/|\.github\/)/;
// 여러 플랫폼의 빌드가 함께 읽는 신원 설정과 그것을 푸는 스크립트.
const IDENTITY = /^client\/build-identity\.json$|^scripts\/mobile\//;
const on = (...res) => new RegExp(res.map((r) => (typeof r === "string" ? r : r.source)).join("|"));

/** 파일마다 따로 도는 파이썬 테스트. 서로 독립이라 함께 돌린다. */
const pythonTests = (root) => [
  ...(tracked(root, /^docs\/prd\/tests\/test_.*\.py$/).length ? [["-m", "unittest", "discover", "-s", "docs/prd/tests"]] : []),
  ...tracked(root, /^(scripts|crates\/rete-module\/scripts)\/(.*\/)?test_.*\.py$/).map((f) => [f]),
  ...tracked(root, /^scripts\/ci\/m0_gate_report\.py$/).map((f) => [f, "--check"]),
];

/** 제품 이름을 여기에 적으면 신원 단일 출처 검사에 걸리므로 프로젝트 정의에서 읽는다. */
const xcode = (root) => now(root, "ios/project.yml").match(/^name: *(\S+)/m)?.[1] ?? "";

const MANAGEMENT_SERVER = ["integration/management/*.test.mjs", "integration/management/registry/*.test.mjs"];
const MANAGEMENT_CONSOLE = ["tests/management/*.test.ts", "management/*.test.ts"];
const MANAGEMENT_INTEGRATION = /^integration\/management\//;
const CLIENT_PACKAGE = /^client\/package\.json$/;

export function managementSourcesPresent(root, name) {
  if (name === "management-server") {
    return MANAGEMENT_SERVER.every((pattern) => globSync(pattern, { cwd: root, withFileTypes: true }).some((entry) => entry.isFile()));
  }
  if (name === "management-console") {
    return MANAGEMENT_CONSOLE.every((pattern) => globSync(pattern, { cwd: join(root, "client"), withFileTypes: true }).some((entry) => entry.isFile()));
  }
  return false;
}

// [이름, 걸리는 경로, 디렉터리, 명령, 돌릴 수 없는 이유, 덧붙일 인자]. 명령 자리에 함수가 있으면 인자 목록마다 파이썬을 하나씩 함께 띄운다.
export const SUITES = [
  // issues.json은 규칙 검사가 본다. 자기 항목을 고칠 때마다 도구 전체를 시험할 필요는 없다.
  ["harness", /^scripts\/harness\/(?!issues\.json$)/, ".", ["node", "--test", "scripts/harness/harness.test.mjs", "scripts/harness/parallel.test.mjs", "scripts/harness/sync-github.test.mjs", "scripts/harness/catalog-audit.test.mjs", "scripts/harness/local-development.test.mjs", "scripts/harness/explicit-scope.test.mjs", "scripts/harness/local-pilots.test.mjs"],
    () => process.env.HARNESS_SELF_TEST && "하네스 시험 안에서는 자기 자신을 다시 돌리지 않음"],
  ["ci-gates", /^(?!docs\/|\.claude\/|scripts\/harness\/).*\/|^Cargo\./, ".", (root) => [["scripts/ci/run_gates.py", "--root", ".", "--out-dir", join(root, "ci-artifacts/harness"), ...SLOW_GATES.flatMap((g) => ["--gate", g])]]],
  ["python", on(PY, IDENTITY), ".", pythonTests],
  ["scripts", on(IDENTITY, "^(\\.github\\/)?scripts\\/(?!harness\\/)"), ".", ["node", "--test"],
    (root) => !scriptTests(root).length && "scripts/와 .github/scripts/에 *.test.mjs가 없음", scriptTests],
  ["rust", on(PROTO, IDENTITY, "^server/"), ".", ["cargo", "test", "--workspace", "--locked"]],
  ["link-wire-only", PROTO, ".", ["cargo", "test", "-p", "rete-link", "--no-default-features", "--locked"]],
  ["web", on(PROTO, IDENTITY, "^web/"), "web", ["cargo", "test", "--locked"]],
  ["client-ui", on(PROTO, "^client/"), "client", ["npm", "test"],
    (root) => !existsSync(join(root, "client/node_modules")) && "client/node_modules 없음 (client에서 npm ci)"],
  ["management-server", on(MANAGEMENT_INTEGRATION, CLIENT_PACKAGE), ".", ["node", "--test", ...MANAGEMENT_SERVER],
    (root) => {
      if (!existsSync(join(root, "integration/management/node_modules"))) return "integration/management/node_modules 없음 (integration/management에서 npm ci)";
      if (spawnSync("openssl", ["version"], { stdio: "ignore" }).error?.code === "ENOENT") return "OpenSSL CLI 없음 (openssl)";
    }],
  ["management-console", on(MANAGEMENT_INTEGRATION, CLIENT_PACKAGE, /^client\/(?:management|src\/components\/management|tests\/management)\//, /^client\/package-lock\.json$/),
    "client", ["node", "--test", ...MANAGEMENT_CONSOLE],
    (root) => !existsSync(join(root, "client/node_modules")) && "client/node_modules 없음 (client에서 npm ci)"],
  ["client-rust", on(PROTO, IDENTITY, "^client/src-tauri/"), "client/src-tauri", ["cargo", "test", "--lib", "--locked"]],
  ["android", on(PROTO, IDENTITY, "^android/"), "android", [win ? "gradlew.bat" : "./gradlew", "testDebugUnitTest", "-Prete.abis=x86_64"],
    (root) => !process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT && !existsSync(join(root, "android/local.properties")) && "Android SDK 없음 (ANDROID_HOME)"],
  ["ios", on(PROTO, IDENTITY, "^ios/"), "ios", ["xcodebuild", "-sdk", "iphonesimulator", "-destination", "platform=iOS Simulator,name=iPhone 17", "test"],
    (root) => (!mac && "macOS에서만 가능") || (!existsSync(join(root, `ios/${xcode(root)}.xcodeproj`)) && "Xcode 프로젝트 없음 (ios에서 xcodegen generate)"),
    (root) => ["-project", `${xcode(root)}.xcodeproj`, "-scheme", xcode(root)]],
];

/** 파이썬 명령 여러 개를 함께 돌리고 하나의 결과로 모은다. 실패한 것만 출력을 보여준다. */
async function pythons(root, calls) {
  if (!calls.length) return { code: 1, why: "돌릴 테스트를 찾지 못함", text: "", count: 0 };
  const one = (args) => new Promise((done) => {
    // 이름은 checks.mjs의 python()과 같은 순서로 찾는다.
    const [cmd, ...pre] = pythonCommand(root);
    const p = spawn(cmd, [...pre, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    let text = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (text += d));
    p.on("error", (e) => done({ args, code: 1, text: e.message }));
    p.on("close", (code) => done({ args, code, text }));
  });
  const all = await Promise.all(calls.map(one));
  const bad = all.filter((r) => r.code !== 0);
  for (const r of bad) console.log(`--- ${r.args.join(" ")}\n${r.text.split("\n").slice(-60).join("\n")}`);
  const ran = all.map((r) => r.text.match(/^Ran (\d+) tests?/m)?.[1]).filter(Boolean);
  // 테스트 파일이라면서 하나도 돌지 않은 것은 통과가 아니다.
  const empty = all.filter((r) => r.code === 0 && /(^|\/)test_[^/]*\.py$/.test(r.args[0]) && !Number(r.text.match(/^Ran (\d+)/m)?.[1]));
  return {
    code: bad.length || empty.length ? 1 : 0,
    why: [...bad.map((r) => `${r.args[0] === "-m" ? r.args.at(-1) : r.args[0]} 종료 코드 ${r.code}`), ...empty.map((r) => `${r.args[0]}에서 돈 테스트가 0개`)].join(", "),
    text: bad.map((r) => r.text).join("\n"),
    count: ran.length ? ran.reduce((n, x) => n + Number(x), 0) : null,
  };
}

/** 출력을 그대로 보여주면서 판정에 쓸 사본을 모은다. */
function tee(cmd, args, cwd) {
  const { NODE_TEST_CONTEXT, ...env } = process.env; // node --test 안에서 불려도 결과 줄이 같은 모양으로 나오게 한다
  return new Promise((done) => {
    // Windows의 npm·gradlew는 배치 파일이라 셸이 필요하다. 인자는 위의 고정 값뿐이다.
    const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: win && /^(npm|gradlew)/.test(cmd) });
    let text = "";
    for (const [from, to] of [[p.stdout, process.stdout], [p.stderr, process.stderr]]) {
      from.on("data", (d) => {
        to.write(d);
        text = (text + d).slice(-4_000_000);
      });
    }
    p.on("error", (e) => done({ missing: e.code === "ENOENT", why: e.message, text }));
    p.on("close", (code, signal) => done({ code, why: `종료 코드 ${code ?? signal}`, text }));
  });
}

/** 실제로 돈 테스트 수. 개수를 알려 주지 않는 도구는 null이며 0과 구분한다. */
function counted(cmd, text) {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const sum = (re) => [...plain.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
  if (cmd === "cargo") return sum(/^test result: \w+\. (\d+) passed/gm);
  if (cmd === "node" || cmd === "npm") return sum(/^(?:ℹ|#) pass (\d+)/gm);
  return null;
}

// 코드와 상관없이 환경 때문에 시작하지 못한 경우. 통과도 실패도 아니므로 따로 센다.
const OUTSIDE = /could not resolve host|couldn't resolve host|failed to download|download of config\.json failed|in the offline mode|offline mode \(via|could not connect to server|failed to connect to|network (?:failure|is unreachable)|connection (?:refused|timed out|reset)|spurious network error|no space left on device|system library [`'"]?\S+ .*was not found|pkg-config (?:command )?(?:could not be|not) found/i;

async function tests(root, files, all) {
  const suites = {};
  const set = (name, state, why, count) => {
    suites[name] = { state, ...(why && { why }), ...(count !== undefined && { count }) };
    if (state !== "pass") console.log(`${{ fail: "FAIL", unrun: "미실행", outside: "환경 문제" }[state]} ${name}\n  ${why}`);
  };
  for (const [name, touches, dir, command, blocked, extra] of SUITES) {
    const many = typeof command === "function" ? command(root) : null;
    const [cmd, ...fixed] = many ? ["python3"] : command;
    const args = [...fixed, ...(extra?.(root) ?? [])];
    const line = many ? many.map((a) => `python3 ${a.join(" ")}`).join(" & ") : `${dir === "." ? "" : `(${dir}) `}${[cmd, ...args].join(" ")}`;
    const touched = files.some((f) => touches.test(f));
    if (!all && !touched) continue;
    const why = blocked?.(root);
    if (why) set(name, "unrun", `${why}: ${line}`);
    else if ((name === "management-server" || name === "management-console") && !managementSourcesPresent(root, name)) {
      set(name, "fail", `각 glob에 일반 테스트 파일이 하나 이상 필요함: ${line}`, 0);
    }
    else {
      console.log(`\n▶ ${name}: ${line}`);
      const r = many ? await pythons(root, many) : await tee(cmd, args, join(root, dir));
      const count = many ? r.count : counted(cmd, r.text);
      if (r.missing) set(name, "unrun", `${cmd} 없음`);
      else if (r.code !== 0) set(name, OUTSIDE.test(r.text) && !count ? "outside" : "fail", r.why, count);
      else if (count === 0) set(name, "fail", "종료 코드는 0이지만 돈 테스트가 0개");
      else set(name, "pass", undefined, count);
    }
    suites[name].touched = touched;
  }
  // 새 폴더의 코드처럼 어느 테스트에도 걸리지 않는 변경을 조용히 통과시키지 않는다.
  const stray = files.filter((f) => CODE.test(f) && existsSync(join(root, f)) && !SUITES.some(([, touches]) => touches.test(f)));
  if (stray.length) {
    set("걸리는 테스트 없음", "unrun", `${stray.slice(0, 10).join(", ")}: verify.mjs의 SUITES에 이 경로를 추가할 것`);
    suites["걸리는 테스트 없음"].touched = true;
  }
  return suites;
}

async function main() {
  const { values } = parseArgs({ options: { test: { type: "boolean" }, all: { type: "boolean" }, base: { type: "string" }, root: { type: "string" }, evidence: { type: "string" } } });
  const root = repoRoot(values.root ?? fileURLToPath(new URL(".", import.meta.url)));
  const base = baseCommit(root, values.base);
  const results = quick(root, base);
  for (const r of results) if (!r.fails.length) console.log(`PASS ${r.id} (${r.rule})`);
  const failed = report(results, 50);
  if (failed) console.log(failed);
  const bad = results.filter((r) => r.fails.length).length;
  console.log(`\n규칙 검사: 통과 ${results.length - bad}, 실패 ${bad} (기준 ${base.slice(0, 7)})`);
  const wanted = values.test || values.all;
  if (bad && wanted) console.log("규칙부터 고칠 것. 테스트는 돌리지 않음");
  const suites = wanted && !bad ? await tests(root, changedFiles(root, base), values.all) : {};
  const n = (state) => Object.values(suites).filter((s) => s.state === state).length;
  if (wanted && !bad) {
    console.log("");
    for (const [name, s] of Object.entries(suites)) if (s.state === "pass") console.log(`통과 ${name}: ${s.count === null ? "개수를 알려 주지 않는 도구" : `${s.count}개`}`);
    console.log(`테스트: 통과 ${n("pass")}, 실패 ${n("fail")}, 환경 문제 ${n("outside")}, 미실행 ${n("unrun")}`);
  }
  const code = bad || n("fail") ? 1 : n("outside") ? 4 : n("unrun") ? 3 : 0;
  // 어느 커밋에서 무엇이 돌았는지 남긴다. 커밋하지 않은 변경이 있으면 그 커밋의 증거가 아니다.
  if (values.evidence) {
    const dirty = git(root, "status", "--porcelain").trim() !== "";
    writeFileSync(values.evidence, `${JSON.stringify({ sha: git(root, "rev-parse", "HEAD").trim(), dirty, base, all: Boolean(values.all), rules: bad ? "fail" : "pass", suites }, null, 2)}\n`);
  }
  return code;
}

/** 바뀐 파일에 걸리는 묶음 이름. */
export const triggered = (files) => SUITES.filter(([, touches]) => files.some((f) => touches.test(f))).map(([name]) => name);

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await main();
  } catch (e) {
    console.error(`실행 불가: ${e.message}`);
    process.exitCode = 2;
  }
}
