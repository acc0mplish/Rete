#!/usr/bin/env node
// 여러 Claude Code 에이전트(또는 터미널)가 이슈를 동시에 맡고, 결과를 하나씩 검증하며 합치는 도구.
//
//   plan [--max N] [--all]     지금 함께 시작할 수 있는 이슈. --all은 끝까지의 예상 순서
//                              ID는 M2-05, 나눈 조각은 M2-05a, 문서 절이 없는 GitHub 이슈는 GH-33이다
//   start <ID> [--explicit-scope]  이슈를 맡는다. 옵션을 쓰면 이슈 고유 범위에서 시작한다
//   resume <ID>                중단된 작업의 상태와 지시문을 다시 보여준다
//   status                     진행 중인 작업 전체
//   widen <ID> <경로>          쓰기 범위를 넓힌다. 다른 작업과 겹치면 거부한다. 동결된 절은 --approved 필요
//   sync <ID>                  통합 브랜치의 새 내용을 작업 폴더로 가져온다
//   scope <ID>                 커밋, 스테이지, 작업 폴더의 쓰기 범위를 검사한다
//   ready <ID> --title "..."   범위와 규칙 검사를 통과하면 합칠 준비가 된 것으로 표시한다
//   review <ID> --sha <SHA> --reviewer <ID> --verdict PASS --evidence <JSON 파일>
//                              조정자가 원래 작업 폴더에서 구현에 참여하지 않은 검토자의 실제 PASS를 기록한다
//   hold <ID> --why "..."      사용자 결정이 필요해 멈춘다
//   merge <ID> [--no-test]     통합 브랜치에 커밋 하나로 합친다. 검증에 실패하면 아무것도 바뀌지 않는다
//   merge-batch <ID> <ID> ...  독립 작업을 각각 한 커밋으로 만들고 검증 한 번으로 함께 반영한다
//   drop <ID>                  작업을 접는다. 내용은 refs/lanes/에 남는다
//   full                       통합 브랜치의 지금 커밋에서 테스트 전부를 돌려 기록한다
//   land                       통합 브랜치를 원래 브랜치로 옮긴다(fast-forward). 푸시는 하지 않는다
//                              그 커밋의 full 기록이 없으면 먼저 돌린다. 돌리지 못한 묶음은 --accept-unrun 이름,이름 으로만 넘긴다
//
// 이슈를 맡았다는 표시는 lane/<ID> 브랜치다. 상태 파일은 .git/rete-lanes/에 두며 커밋하지 않는다.
// 통합 브랜치는 검증을 통과한 커밋으로만 움직이므로 중간에 꺼져도 깨진 상태가 남지 않는다.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { APPROVED, changedFiles, git, INTEGRATION, now, python, quick, REMOVED, report, run, snapshot, trailers } from "./checks.mjs";
import { canonical, collect, CMP_DOC, ISSUE_DOC, lacks, LANE_ID, LIST, MAP_DOC, problems, unlisted, unmapped } from "./issues.mjs";
import { covers, GITHUB_STATES_SCOPE, overlap, sections, together, violations, whole } from "./scopes.mjs";

const SELF = "scripts/harness/parallel.mjs";
const DISK = 20; // GB. 이보다 적으면 여러 Rust 빌드가 도중에 디스크를 다 쓸 수 있다
const TITLE = /^(?:feat|fix|perf|refactor|docs|test|build|ci|chore|style|revert)(?:\(([a-z,]+)\))?!?: \S/;

class Stop extends Error {}
/** 코드 탓이 아니라 환경 때문에 판정하지 못함. */
class Outside extends Stop {}
const stop = (msg) => {
  throw new Stop(msg);
};

// ── 저장소와 상태 파일 ──────────────────────────────────────────────

function open(cwd) {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
  const main = resolve(git(cwd, "worktree", "list", "--porcelain").match(/^worktree (.+)$/m)[1]);
  const dir = join(common, "rete-lanes");
  mkdirSync(dir, { recursive: true });
  return { main, dir, lanes: join(main, ".lanes"), tip: () => ref(main, `refs/heads/${INTEGRATION}`) };
}

function ref(root, name) {
  const r = run("git", ["rev-parse", "--verify", "-q", `${name}^{commit}`], root);
  return r.code === 0 ? r.out.trim() : null;
}

function save(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  for (let left = 20; ; left--) {
    try {
      return renameSync(tmp, file);
    } catch (e) {
      if (!left || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      pause(50); // Windows에서는 다른 명령이 읽는 동안 바꾸지 못한다
    }
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const stateFile = (repo, id) => join(repo.dir, `${id}.json`);
const load = (repo, id) => (existsSync(stateFile(repo, id)) ? JSON.parse(readFileSync(stateFile(repo, id), "utf8")) : null);
const put = (repo, lane, change) => save(stateFile(repo, lane.id), Object.assign(lane, change));
const active = (repo) => readdirSync(repo.dir).filter((f) => f.endsWith(".json") && LANE_ID.test(f.slice(0, -5))).sort().map((f) => load(repo, f.slice(0, -5)));
const pathOf = (repo, id) => join(repo.lanes, id);

/** 최신 상태 파일을 다시 읽어 고친다. 앞서 읽어 둔 값을 그대로 쓰면 그 사이의 widen이 사라진다. */
const update = (repo, id, change) => claim(repo, () => {
  const lane = need(repo, id);
  put(repo, lane, typeof change === "function" ? change(lane) : change);
});

/** 폴더가 그 자체로 git 작업 폴더인가. 아니면 거기서 실행한 git이 바깥의 원래 폴더를 고친다. */
function isTree(dir) {
  if (!existsSync(dir)) return false;
  const r = run("git", ["rev-parse", "--show-toplevel"], dir);
  return r.code === 0 && realpathSync.native(r.out.trim()) === realpathSync.native(dir);
}

/** 이슈의 작업 폴더. 폴더가 깨졌거나 다른 브랜치면 멈춘다. */
function folder(repo, id) {
  const dir = pathOf(repo, id);
  if (!isTree(dir)) stop(`${id}의 작업 폴더가 없거나 깨짐. node ${SELF} resume ${id}로 되살릴 것`);
  const on = run("git", ["symbolic-ref", "--short", "-q", "HEAD"], dir).out.trim();
  if (on !== `lane/${id}`) stop(`${id}의 작업 폴더가 ${on || "분리된 HEAD"}에 있음. 그 폴더에서 git switch lane/${id}를 할 것`);
  return dir;
}

/** git이 모르는 폴더를 지우지 않고 옆으로 치운다. */
function aside(repo, dir) {
  if (!existsSync(dir)) return;
  const to = join(repo.lanes, "_lost", `${basename(dir)}-${Date.now()}`);
  mkdirSync(dirname(to), { recursive: true });
  renameSync(dir, to);
  console.log(`git이 관리하지 않는 폴더를 치움: ${to} (필요 없으면 지워도 됨)`);
}

/** 죽은 프로세스의 잠금을 지운다. 한 번에 하나만 하지 않으면 방금 새로 잡힌 잠금을 지울 수 있다. */
function reclaim(file, pid) {
  const guard = `${file}.reclaim`;
  try {
    writeFileSync(guard, "", { flag: "wx" });
  } catch {
    try {
      if (Date.now() - statSync(guard).mtimeMs > 10_000) rmSync(guard, { force: true });
    } catch {}
    return;
  }
  try {
    if (Number(readFileSync(file, "utf8")) === pid) rmSync(file, { force: true });
  } catch {
  } finally {
    rmSync(guard, { force: true });
  }
}

/** 실행 중인 프로세스가 쥔 잠금은 기다리고, 죽은 프로세스가 남긴 잠금은 치운다. */
function locked(repo, name, waitMs, fn) {
  const file = join(repo.dir, `${name}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let pid = 0;
    let age = 0;
    try {
      pid = Number(readFileSync(file, "utf8"));
      age = Date.now() - statSync(file).mtimeMs;
    } catch {
      continue; // 방금 풀렸다
    }
    let alive = age < 5000; // 막 만들어 아직 번호를 적지 않았을 수 있다
    if (pid) {
      try {
        process.kill(pid, 0);
        alive = name !== "claims" || age < 120_000; // 번호가 다른 프로그램에 다시 쓰였을 수 있다. 상태 변경은 몇 초면 끝난다
      } catch (e) {
        alive = e.code === "EPERM";
      }
    }
    if (!alive) reclaim(file, pid);
    else if (Date.now() > until) stop(name === "merge" ? `다른 통합이 진행 중 (프로세스 ${pid}). 끝난 뒤 다시 실행할 것. 그 프로세스가 parallel.mjs가 아니면 ${file}을 지울 것` : `다른 명령이 상태를 바꾸는 중 (프로세스 ${pid})`);
    pause(alive ? 50 : 5);
  }
  try {
    return fn();
  } finally {
    rmSync(file, { force: true });
  }
}
const claim = (repo, fn) => locked(repo, "claims", 30_000, fn);

/** 통합 브랜치에 있는 이슈와 목록. 작업 폴더에서 고친 것은 합쳐진 뒤에야 효력이 있다. */
function plans(repo, at = repo.tip() ?? "HEAD") {
  const show = (path) => {
    const r = run("git", ["show", `${at}:${path}`], repo.main);
    if (r.code !== 0) stop(`${at === "HEAD" ? "현재 커밋" : INTEGRATION}에 ${path}가 없음. 하네스를 커밋한 뒤 실행할 것`);
    return r.out;
  };
  show(SELF);
  const got = gather(repo.main, at, show);
  return { ...got, shared: together(got.list) };
}
/** 그 커밋의 이슈 문서와 목록을 읽는다. */
const gather = (dir, at, show = (path) => git(dir, "show", `${at}:${path}`)) => collect(git(dir, "ls-tree", "-r", "--name-only", "-z", at, "--", "docs/prd").split("\0").filter((p) => ISSUE_DOC.test(p) || MAP_DOC.test(p) || CMP_DOC.test(p)), show);

function need(repo, id) {
  return load(repo, id) ?? stop(`${id}은(는) 진행 중인 작업이 아님. node ${SELF} status로 확인할 것`);
}

function clean(dir, what) {
  if (git(dir, "status", "--porcelain", "--untracked-files=all").trim()) stop(`${what}에 커밋하지 않은 변경이 있음: ${dir}`);
}

// ── 고르기 ────────────────────────────────────────────────────────

const forecastDependencies = (it) => it.closedPending === true ? it.pendingDependencies : [...it.hard, ...it.partial];

/** 뒤에 남은 일이 긴 이슈일수록 먼저 한다(임계 경로). */
function tails(issues) {
  const memo = new Map();
  const visiting = new Set();
  const tail = (id) => {
    if (!memo.has(id)) {
      if (visiting.has(id)) stop(`순환 의존: ${id}`);
      visiting.add(id);
      const it = issues.get(id);
      const next = [...issues.values()].filter((i) => !i.done && forecastDependencies(i).includes(id));
      const days = it.done || it.closedPending === true ? 0 : it.days;
      memo.set(id, days + Math.max(0, ...next.map((i) => tail(i.id))));
      visiting.delete(id);
    }
    return memo.get(id);
  };
  for (const id of issues.keys()) tail(id);
  return memo;
}

const missing = (issues, ids) => ids.filter((d) => !issues.get(d)?.done);

function pick(issues, busy, room, done = (id) => issues.get(id)?.done, forecasting = false) {
  const rank = tails(issues);
  const order = [...issues.keys()];
  const ready = order.filter((id) => {
    const it = issues.get(id);
    if (done(id) || it.closedPending === true || it.outside || it.awaitingGithubState || !it.listed || busy.some((b) => b.id === id)) return false;
    return forecasting ? [...it.hard, ...it.partial].every(done) : !lacks(issues, it, done).length;
  });
  ready.sort((a, b) => rank.get(b) - rank.get(a) || order.indexOf(a) - order.indexOf(b));
  const chosen = [];
  const waiting = [];
  for (const id of ready) {
    const clash = [...busy, ...chosen].map((o) => ({ id: o.id, on: overlap(whole(issues.get(id)), whole(o)) })).find((c) => c.on.length);
    if (clash) waiting.push({ id, why: `${clash.id}와 ${clash.on.join(", ")}이(가) 겹침` });
    else if (chosen.length >= room) waiting.push({ id, why: "자리 없음" });
    else chosen.push({ id, doc: issues.get(id).doc, scope: issues.get(id).scope });
  }
  return { chosen, waiting, rank };
}

/** 사용자 결정과 배정하지 않는 이슈는 바로 풀린다고 치고 끝까지의 순서를 어림한다. */
function forecast(issues, max) {
  const pending = [...issues.values()].filter((i) => i.closedPending === true);
  const done = new Set([...issues.values()].filter((i) => i.closedPending !== true && (i.done || i.outside || !i.listed)).map((i) => i.id));
  for (const it of pending) {
    const unknown = it.pendingDependencies.filter((d) => !issues.has(d));
    if (unknown.length) stop(`${it.id}: 등록되지 않은 선행 이슈: ${unknown.join(", ")}`);
  }
  const running = [];
  const log = [];
  let t = 0;
  for (;;) {
    // 배정 없이 끝나는 연쇄 의존을 같은 시점에 모두 반영한다.
    let previousSize;
    do {
      previousSize = done.size;
      for (const it of pending) if (it.pendingDependencies.every((d) => done.has(d))) done.add(it.id);
    } while (done.size > previousSize);
    for (const c of pick(issues, running, max - running.length, (id) => done.has(id), true).chosen) {
      const lane = { ...c, from: t, to: t + issues.get(c.id).days };
      running.push(lane);
      log.push(lane);
    }
    if (!running.length) return { log, days: t };
    t = Math.min(...running.map((r) => r.to));
    for (let i = running.length - 1; i >= 0; i--) if (running[i].to === t) done.add(running.splice(i, 1)[0].id);
  }
}

function plan(repo, max, all) {
  const got = plans(repo);
  const { issues } = got;
  if (all) {
    const { log, days } = forecast(issues, max);
    for (const l of log) console.log(`${String(l.from).padStart(5)} → ${String(l.to).padStart(4)}일  ${l.id} ${issues.get(l.id).title}${issues.get(l.id).blocked ? " [결정 필요]" : ""}`);
    const serial = log.reduce((n, l) => n + l.to - l.from, 0);
    console.log(`\n동시 ${max}개: ${days}일, 하나씩: ${serial}일 (크기 표기의 중앙값 기준. 사용자 결정은 바로 난다고 침. 통합·검토 시간은 빠짐)`);
    return;
  }
  const busy = active(repo);
  const { chosen, waiting } = pick(issues, busy, Math.max(0, max - busy.length));
  if (busy.length) console.log(`진행 중: ${busy.map((b) => b.id).join(", ")}\n`);
  console.log(chosen.length ? "지금 함께 시작할 수 있음:" : "지금 새로 시작할 수 있는 이슈가 없음");
  for (const { id, scope } of chosen) {
    const p = missing(issues, issues.get(id).partial);
    const before = git(repo.main, "for-each-ref", "--format=x", `refs/lanes/merged/${id}`).split("\n").filter(Boolean).length;
    console.log(`  ${id} ${issues.get(id).title}${before ? ` [앞서 ${before}번 합침. 지금 할 수 있는 일이 남았는지 먼저 볼 것]` : ""}${p.length ? ` [${p.join(", ")} 전에는 일부만]` : ""}\n      ${scope.join(", ")}`);
  }
  if (waiting.length) console.log(`\n선행은 끝났지만 기다림:\n${waiting.map((w) => `  ${w.id}: ${w.why}`).join("\n")}`);
  const pending = [...issues.values()].filter((i) => i.closedPending === true);
  if (pending.length) console.log(`\nGitHub 종료 · 선행 완료 대기:\n${pending.map((i) => `  ${i.id}: ${missing(issues, i.pendingDependencies).join(", ")}`).join("\n")}`);
  // 앞이 끝나면 풀리는 것은 빼고, 사람이 풀어야 하는 것만 보인다.
  const human = [...issues.values()].filter((i) => !i.done && i.closedPending !== true && i.listed && !i.of && (i.blocked || i.hard.some((d) => !issues.get(d)?.done && issues.get(d)?.outside)));
  if (human.length) console.log(`\n사용자가 정해야 풀림:\n${human.map((i) => `  ${i.id}: ${[i.blocked, ...i.hard.filter((d) => !issues.get(d)?.done && issues.get(d)?.outside).map((d) => `${d} ${issues.get(d).title} (${issues.get(d).outside})`)].filter(Boolean).join(" / ")}`).join("\n")}`);
  if (unlisted(issues).length) console.log(`\n${LIST}에 없어 배정할 수 없음: ${unlisted(issues).join(", ")}`);
  const off = problems(got).filter((p) => !p.includes("배정할 수 없음"));
  if (off.length) console.log(`\n문서와 목록이 맞지 않음:\n${off.map((p) => `  ${p}`).join("\n")}`);
  remind(issues);
}

function remind(issues) {
  const late = unmapped(issues);
  if (late.length) console.log(`\n이슈 문서에는 완료인데 매핑 표(docs/prd/M*-issue-map.md)에는 아님: ${late.join(", ")}`);
}

// ── 작업 폴더 ──────────────────────────────────────────────────────

function brief(repo, lane) {
  const { issues, shared } = plans(repo);
  const it = issues.get(lane.id);
  const dir = pathOf(repo, lane.id);
  const partial = missing(issues, it.partial);
  return [
    `작업 폴더: ${dir}`,
    `브랜치: lane/${lane.id} (기준: ${INTEGRATION} ${lane.base.slice(0, 7)})`,
    `쓰기 범위: ${whole(lane).join(", ")}`,
    `함께 쓰는 파일(범위에 넣지 않아도 됨): ${Object.keys(shared).join(", ")}`,
    ...(lane.explicitScope ? [`명시 범위 모드 (--explicit-scope). 추가 파일마다 node ${SELF} widen ${lane.id} <파일 경로>를 실행할 것`] : []),
    ...(it.note ? [`참고: ${it.note}`] : []),
    ...(it.soft.length ? [`맞춰 볼 이슈: ${it.soft.join(", ")}`] : []),
    ...(partial.length ? [`일부만 가능: ${partial.join(", ")}이(가) 끝나기 전이다. 그 결과가 필요 없는 부분까지만 하고 완료로 표시하지 않는다`] : []),
    "",
    it.body,
  ].join("\n");
}

function init(repo) {
  if (repo.tip()) return;
  const trunk = run("git", ["symbolic-ref", "--short", "-q", "HEAD"], repo.main).out.trim();
  if (!trunk) stop("원래 폴더가 브랜치 위에 있지 않음. main 같은 브랜치를 체크아웃한 뒤 시작할 것");
  plans(repo); // 하네스가 커밋돼 있는지 확인한다
  save(join(repo.dir, "config.json"), { trunk });
  git(repo.main, "branch", "--no-track", INTEGRATION, "HEAD");
  console.log(`통합 브랜치 ${INTEGRATION}을(를) ${trunk}에서 만듦`);
}

function addWorktree(repo, dir, ...args) {
  aside(repo, dir);
  git(repo.main, "worktree", "prune");
  git(repo.main, "worktree", "add", "-q", ...args.slice(0, -1), dir, args.at(-1));
}

function start(repo, id, explicitScope) {
  const lane = claim(repo, () => {
    init(repo);
    const { issues } = plans(repo);
    const it = issues.get(id) ?? stop(`${id}은(는) docs/prd의 이슈 문서에도 ${LIST}에도 없음`);
    if (it.closedPending === true) stop(`${id}은(는) GitHub 종료 상태이며 선행 완료 대기 중: ${missing(issues, it.pendingDependencies).join(", ")}`);
    if (it.done) stop(`${id}은(는) 이미 끝난 이슈`);
    if (it.outside) stop(`${id}은(는) 배정하지 않는 이슈: ${it.outside}`);
    if (!it.listed || !it.scope.length) stop(`${LIST}에 ${id}의 쓰기 범위가 없음. 의존과 범위를 적고 커밋한 뒤 시작할 것`);
    if (load(repo, id) || ref(repo.main, `refs/heads/lane/${id}`)) stop(`${id}은(는) 이미 누가 맡음. 이어서 하려면 node ${SELF} resume ${id}`);
    const lack = missing(issues, it.hard);
    if (lack.length) {
      const own = lack.filter((d) => it.parts?.includes(d));
      stop(`${id}의 선행이 아직 끝나지 않음: ${lack.join(", ")}${own.length ? `\n${id}은(는) 나눠 둔 이슈라 조각부터 맡길 것` : ""}`);
    }
    if (it.blocked) stop(`${id}은(는) 사용자가 먼저 정해야 함: ${it.blocked}\n정해졌으면 ${LIST}에서 blocked를 지우고 커밋할 것`);
    const made = { id, doc: it.doc, state: "working", base: repo.tip(), scope: explicitScope ? [] : it.scope, started: new Date().toISOString(), ...(explicitScope && { explicitScope: true }) };
    apart(repo, made);
    put(repo, made, {}); // 폴더를 만들다 꺼져도 다른 작업이 이 범위를 알 수 있게 먼저 적는다
    try {
      addWorktree(repo, pathOf(repo, id), "-b", `lane/${id}`, "--no-track", INTEGRATION);
    } catch (e) {
      rmSync(stateFile(repo, id), { force: true });
      throw e;
    }
    return made;
  });
  console.log(brief(repo, lane));
  const { bavail, bsize } = statfsSync(repo.main);
  const free = Math.round((bavail * bsize) / 2 ** 30);
  if (free < DISK) console.log(`\n디스크 여유가 ${free}GB뿐임. 작업 폴더마다 빌드 결과가 따로 쌓이므로 새 작업을 더 시작하기 전에 비울 것`);
}

function apart(repo, lane) {
  for (const o of active(repo)) {
    const on = o.id === lane.id ? [] : overlap(whole(lane), whole(o));
    if (on.length) stop(`${lane.id}은(는) 진행 중인 ${o.id}와 겹침: ${on.join(", ")}`);
  }
}

/** 상태 파일, 폴더, 브랜치 가운데 무엇이 사라졌어도 남은 것으로 되살린다. */
function resume(repo, id) {
  const lane = claim(repo, () => {
    let found = load(repo, id);
    const branch = ref(repo.main, `refs/heads/lane/${id}`);
    if (!found) {
      if (!branch) stop(`${id}은(는) 진행 중인 작업이 아님. 새로 시작하려면 start ${id}`);
      found = { id, base: git(repo.main, "merge-base", INTEGRATION, branch).trim(), doc: plans(repo).issues.get(id)?.doc, scope: plans(repo).issues.get(id)?.scope ?? stop(`${id}이(가) ${INTEGRATION}의 이슈 목록에 없음`), started: new Date().toISOString() };
      apart(repo, found);
    }
    const dir = pathOf(repo, id);
    if (!branch) git(repo.main, "branch", "--no-track", `lane/${id}`, (found.sha && ref(repo.main, found.sha)) || INTEGRATION);
    if (!isTree(dir)) addWorktree(repo, dir, `lane/${id}`);
    // 읽기만 한 resume이 이미 넘긴 작업을 되돌리면 안 된다. ready 뒤에 커밋이 생겼는지는 merge가 본다.
    put(repo, found, found.state === "ready" ? {} : { state: "working" });
    return found;
  });
  const dir = folder(repo, id);
  console.log(brief(repo, lane));
  console.log(`\n지금까지의 커밋:\n${git(dir, "log", "--oneline", `${INTEGRATION}..HEAD`).trim() || "없음"}`);
  console.log(`커밋하지 않은 변경:\n${git(dir, "status", "--short").trimEnd() || "없음"}`);
  if (lane.note) console.log(`마지막 기록: ${lane.note}`);
  if (lane.title) console.log(`지난 ready의 제목: ${lane.title}`);
  behind(repo, id);
}

/** 통합 브랜치에 아직 가져오지 않은 커밋이 있으면 알린다. 옛 검사로 통과한 것을 믿지 않게 한다. */
function behind(repo, id) {
  const n = Number(git(repo.main, "rev-list", "--count", `lane/${id}..${INTEGRATION}`));
  if (n) console.log(`${INTEGRATION}에 이 작업이 아직 가져오지 않은 커밋 ${n}개가 있음. 커밋한 뒤 node ${SELF} sync ${id}`);
}

/** 갈라진 뒤 범위를 벗어난 변경. sha를 생략하면 스테이지와 작업 폴더도 본다. */
function outside(repo, lane, sha, batch) {
  const dir = sha ? repo.main : folder(repo, lane.id);
  const head = sha ?? ref(dir, "HEAD");
  const base = git(dir, "merge-base", head, batch?.from ?? INTEGRATION).trim();
  const diff = (...args) => git(dir, "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", ...args, "--").split("\0").filter(Boolean);
  const committed = diff(base, head);
  const staged = sha ? [] : diff("--cached", base);
  const working = sha ? [] : changedFiles(dir, base);
  const files = [...new Set([...committed, ...staged, ...working])];
  const before = snapshot(dir, base, files);
  const shared = batch?.shared ?? plans(repo).shared;
  const scopes = batch ? [lane, { ...lane, scope: [...batch.issue.scope, ...(lane.widened ?? [])] }] : [lane];
  const check = (paths, read) => scopes.flatMap((owner) => violations(owner, shared, paths, before, read));
  const bad = new Set(check(committed, snapshot(dir, head, committed)));
  if (!sha) {
    for (const path of check(staged, snapshot(dir, "", staged))) bad.add(path);
    for (const path of check(working, (p) => now(dir, p))) bad.add(path);
  }
  return { base, files, bad: [...bad] };
}

function checkScope(repo, lane, sha, batch) {
  const result = outside(repo, lane, sha, batch);
  if (result.bad.length) stop(`${lane.id}의 쓰기 범위를 벗어남:\n  ${result.bad.join("\n  ")}\n필요한 변경이면 widen으로 넓힐 것`);
  return result;
}

function scope(repo, id) {
  const { files } = checkScope(repo, need(repo, id));
  console.log(`${id} 쓰기 범위 통과 (${files.length}개 변경 경로)`);
}

function status(repo) {
  const lanes = active(repo);
  console.log(repo.tip() ? `${INTEGRATION} ${git(repo.main, "log", "-1", "--format=%h %s", INTEGRATION).trim()}` : "아직 시작한 병렬 작업이 없음");
  if (repo.tip()) {
    const line = git(repo.main, "rev-list", "--first-parent", "-n", "200", INTEGRATION).split("\n").filter(Boolean);
    const at = line.findIndex((sha) => clear(proven(repo, sha)));
    console.log(at === 0 ? "전체 검사: 지금 커밋에서 통과" : at > 0 ? `전체 검사: 마지막으로 통과한 뒤 커밋 ${at}개가 더 쌓임` : "전체 검사: 통과한 기록이 없음");
  }
  const label = { working: "작업 중", ready: "합칠 준비됨", hold: "결정 대기", returned: "되돌아옴" };
  for (const lane of lanes) {
    let dir;
    try {
      dir = folder(repo, lane.id);
    } catch (e) {
      console.log(e.message);
      continue;
    }
    const dirty = git(dir, "status", "--porcelain", "-z", "--no-renames").split("\0").filter(Boolean).map((l) => join(dir, l.slice(3)));
    const last = Math.max(Number(git(dir, "log", "-1", "--format=%ct")) * 1000, Date.parse(lane.started), ...dirty.filter(existsSync).map((f) => lstatSync(f).mtimeMs));
    const { bad } = outside(repo, lane);
    const n = git(dir, "rev-list", "--count", `${INTEGRATION}..HEAD`).trim();
    console.log(`${lane.id} ${label[lane.state] ?? lane.state} · 커밋 ${n} · 미커밋 ${dirty.length} · 마지막 변경 ${Math.round((Date.now() - last) / 60000)}분 전${bad.length ? ` · 범위 밖 ${bad.join(", ")}` : ""}${lane.unmet ? ` · 남은 수용 기준 ${lane.unmet}` : ""}${lane.note ? `\n    ${lane.note}` : ""}`);
  }
}

async function widen(repo, id, path, approved) {
  if (!path || /(^|\/)\.\.(\/|$)|^\/|[*\\]|^#|#$|#[^#]*#/.test(path)) stop("저장소 기준 상대 경로를 줄 것. 폴더는 '/'로 끝낸다");
  const tip = repo.tip() ?? INTEGRATION, plan = plans(repo, tip);
  if (Object.hasOwn(plan.shared, path)) stop(`${path}은(는) 함께 쓰는 파일이라 범위에 넣지 않아도 됨`);
  const [doc, section] = path.split("#");
  const listSection = path === GITHUB_STATES_SCOPE || (doc === LIST && LANE_ID.test(section ?? ""));
  const tracked = git(repo.main, "ls-tree", "-r", "--name-only", "-z", tip, "--", listSection ? LIST : "docs/prd").split("\0");
  const parts = tracked.filter((f) => listSection ? f === LIST : f.endsWith(".md") && covers(doc, f)).map((f) => [f, sections(f, git(repo.main, "show", `${tip}:${f}`))]);
  const absent = section && !parts[0]?.[1].has(section);
  const newPart = absent && doc === LIST && listSection && /[a-z]$/.test(section) && await import("./new-part-scope.mjs");
  // 이슈 문서와 매핑 표의 "동결"은 할 일의 이름이라 뺀다.
  const frozen = parts.filter(([f]) => !ISSUE_DOC.test(f) && !MAP_DOC.test(f)).flatMap(([f, s]) => [...s].filter(([k, text]) => (!section || k === section) && text.split("\n")[0].includes("동결")).map(([k]) => `${f}#${k}`));
  if (frozen.length && !approved) stop(`동결된 절이라 사용자 승인이 필요함: ${frozen.join(", ")}\n필요한 절만 지정하거나, hold로 묻고 승인받은 뒤 --approved를 붙일 것`);
  claim(repo, () => {
    const lane = need(repo, id);
    if (absent && (!newPart || !newPart.canReservePart(plan, lane, section))) stop(`${doc}에 '${section}' 절이 없음`);
    for (const o of active(repo)) {
      const on = o.id === id ? [] : overlap([path], whole(o));
      if (on.length) stop(`${path}은(는) ${o.id}가 쓰는 중: ${on.join(", ")}. ${o.id}가 합쳐진 뒤 sync하거나 hold로 멈출 것`);
    }
    if (newPart && repo.tip() !== tip) stop("Integration changed during widen. Retry against the current catalog.");
    put(repo, lane, { scope: [...new Set([...lane.scope, path])], widened: [...new Set([...(lane.widened ?? []), path])] });
  });
  console.log(`${id}의 범위에 ${path} 추가`);
  if (frozen.length) console.log(`승인받은 절을 고친 커밋의 메시지 끝에 적을 것:\n${frozen.map((f) => `${APPROVED}: ${f}`).join("\n")}`);
}

const generators = (dir) => JSON.parse(now(dir, LIST)).generated ?? [];

/** 충돌한 파일 가운데 생성물만 풀고, 사람이 풀어야 할 파일을 돌려준다. */
function settle(dir) {
  const stuck = git(dir, "diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean);
  // 목록 자체가 충돌했으면 무엇이 생성물인지 알 수 없으므로 우리 쪽 판에서 읽는다.
  const made = new Set((stuck.includes(LIST) ? (JSON.parse(git(dir, "show", `HEAD:${LIST}`)).generated ?? []) : generators(dir)).flatMap((g) => g.files));
  const left = [];
  for (const f of stuck) {
    const lock = f.endsWith("Cargo.lock");
    if (!made.has(f) && !lock) {
      left.push(f);
      continue;
    }
    if (run("git", ["checkout", "--ours", "--", f], dir).code !== 0) {
      left.push(f); // 한쪽이 지운 파일
      continue;
    }
    // 우리 쪽 잠금 파일에서 시작해 새 매니페스트에 필요한 것만 더한다.
    if (lock && run("cargo", ["metadata", "--format-version", "1"], join(dir, dirname(f))).code !== 0) left.push(f);
    else git(dir, "add", "--", f);
  }
  return left;
}

/**
 * 두 작업이 각자 다시 만든 생성물은 충돌 없이 합쳐져도 틀릴 수 있어, 맞지 않는 것을 다시 만든다.
 * 생성기끼리 서로의 결과를 읽으므로 모두 맞을 때까지 되풀이한다.
 */
function regenerate(dir) {
  const list = generators(dir);
  let odd = [];
  for (let round = 0; round < 3; round++) {
    odd = list.filter((g) => python(dir, [g.run, "--check"]).code !== 0);
    if (!odd.length) break;
    for (const g of odd) {
      const r = python(dir, [g.run]);
      if (r.code !== 0) stop(`${g.run}이(가) 실패해 생성물을 다시 만들지 못함:\n${(r.out + r.err).trim().split("\n").slice(-20).join("\n")}`);
      git(dir, "add", "--", ...g.files);
    }
  }
  if (odd.length && list.some((g) => python(dir, [g.run, "--check"]).code !== 0)) stop(`생성물이 서로 맞지 않음: ${odd.map((g) => g.run).join(", ")}. 작업 폴더에서 --check로 원인을 확인할 것`);
}

function sync(repo, id) {
  need(repo, id);
  const dir = folder(repo, id);
  if (ref(dir, "MERGE_HEAD")) stop(`앞선 sync의 충돌을 푸는 중. 남은 파일: ${git(dir, "diff", "--name-only", "--diff-filter=U").trim().split("\n").join(", ") || "없음, 생성물을 다시 만들고 커밋하면 끝"}`);
  clean(dir, id);
  const r = run("git", ["merge", "--no-ff", "--no-commit", INTEGRATION], dir);
  if (/up to date/i.test(r.out)) return console.log("이미 최신");
  const left = settle(dir);
  if (left.length) {
    update(repo, id, (l) => (l.state === "hold" ? {} : { state: "working", note: `sync 충돌: ${left.join(", ")}` }));
    stop(`충돌을 풀어야 함: ${left.join(", ")}\n양쪽 의도를 모두 살려 고친 다음 git add -A, 생성물 다시 만들기(${generators(dir).map((g) => `python3 ${g.run}`).join(", ")}), git add -A, git commit --no-edit 순서로 끝낼 것${left.some((f) => f.endsWith("Cargo.lock")) ? "\nCargo.lock은 Cargo.toml을 고친 다음 그 폴더에서 cargo metadata --format-version 1을 돌리면 다시 만들어진다" : ""}`);
  }
  if (r.code !== 0 && !ref(dir, "MERGE_HEAD")) stop(`git merge 실패: ${(r.err || r.out).trim()}`);
  regenerate(dir);
  git(dir, "commit", "-q", "--no-edit");
  update(repo, id, (l) => (l.state === "hold" ? {} : { state: "working", note: undefined }));
  console.log(`${INTEGRATION}의 새 내용을 가져옴`);
}

function ready(repo, id, title) {
  const lane = need(repo, id);
  const dir = folder(repo, id);
  title ??= lane.title;
  const named = (title ?? "").match(TITLE) ?? stop('--title "feat(link): ..." 형식의 커밋 제목이 필요함 (docs/development.md PR titles)');
  const known = now(dir, ".github/workflows/pr-title.yml").split("scopes: |")[1]?.match(/^\s+[a-z]+$/gm)?.map((s) => s.trim()) ?? [];
  const odd = (named[1]?.split(",") ?? []).filter((s) => known.length && !known.includes(s));
  if (odd.length) stop(`커밋 제목의 scope ${odd.join(", ")}은(는) .github/workflows/pr-title.yml에 없음. 빼거나 다음에서 고를 것: ${known.join(", ")}`);
  checkScope(repo, lane);
  clean(dir, id);
  const sha = ref(dir, "HEAD");
  const { base, files } = checkScope(repo, lane, sha);
  if (!files.length) stop(`${id}에 합칠 변경이 없음`);
  const failed = report(quick(dir, base), 20);
  // 검사를 바꾸는 것이 승인된 작업이면 그 작업 폴더의 새 검사로 본다.
  const renewed = failed && trailers(dir, base, APPROVED).includes("scripts/harness/") && run(process.execPath, [join(dir, "scripts/harness/verify.mjs"), "--base", base], dir).code === 0;
  if (failed && !renewed) stop(failed);
  const it = gather(dir, sha).issues.get(id) ?? stop(`${id}이(가) 이 작업 폴더의 이슈 목록에서 사라짐`);
  update(repo, id, (current) => {
    checkScope(repo, current, sha);
    return { state: "ready", sha, title, reviews: current.sha === sha ? current.reviews : undefined, note: undefined, unmet: it.done ? 0 : it.total - it.met };
  });
  console.log(`${id} 합칠 준비됨. SHA: ${sha}. 독립 검토 PASS 2건을 review로 기록한 뒤 node ${SELF} merge ${id}`);
  console.log("ready는 규칙 검사만 한다. 테스트 결과는 보고에 적고, 최종 판정은 merge가 합친 결과로 한다");
  behind(repo, id);
  if (!it.done) console.log(it.of ? `"done": true가 없어 합쳐도 조각이 열린 채 남음` : it.doc ? `수용 기준 ${it.met}/${it.total}만 표시됨. 합쳐도 이슈는 열린 채 남아 plan에 다시 나옴` : `${id}은(는) 합쳐도 열린 채 남음. 끝났는지는 GitHub와 매핑 표에서 사용자가 정함`);
}

function assertIntegrationDetached(repo) {
  if (git(repo.main, "worktree", "list", "--porcelain").includes(`branch refs/heads/${INTEGRATION}\n`)) stop(`${INTEGRATION}이(가) 어떤 폴더에 체크아웃돼 있어 옮길 수 없음. 다른 브랜치로 바꿀 것`);
}

/** 통합 폴더를 그 커밋의 깨끗한 상태로 만든다. 의존성처럼 무시되는 파일은 남긴다. */
function integration(repo, from, batch = false) {
  const dir = join(repo.lanes, "_integration");
  assertIntegrationDetached(repo);
  if (batch && existsSync(dir)) {
    const top = git(dir, "rev-parse", "--show-toplevel").trim();
    const common = (cwd) => realpathSync.native(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim());
    const head = run("git", ["symbolic-ref", "-q", "HEAD"], dir);
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(join(dir, ".git")).isFile() ||
        realpathSync.native(top) !== realpathSync.native(dir) || common(dir) !== common(repo.main) || head.error || head.code !== 1) {
      stop(`Invalid detached integration worktree: ${dir}`);
    }
  } else if (batch) {
    git(repo.main, "worktree", "add", "-q", "--detach", dir, from);
  } else if (!isTree(dir)) {
    addWorktree(repo, dir, "--detach", INTEGRATION);
  }
  const stale = join(git(dir, "rev-parse", "--absolute-git-dir").trim(), "index.lock");
  if (existsSync(stale) && Date.now() - statSync(stale).mtimeMs > 10_000) rmSync(stale, { force: true }); // 통합은 한 번에 하나라 남은 잠금은 꺼진 통합의 것이다
  git(dir, "reset", "-q", "--hard");
  git(dir, "clean", "-qfd");
  git(dir, "checkout", "-q", "--detach", from);
  return dir;
}

/**
 * 통합 후보를 따로 만든 폴더에서 조립하고 검증한 뒤에만 통합 브랜치를 옮긴다.
 * compose가 던지거나 검증이 실패하면 브랜치는 그대로다.
 */
function integrate(repo, name, test, compose, batch) {
  const from = batch?.from ?? repo.tip();
  const dir = integration(repo, from, Boolean(batch));
  const candidate = compose(dir);
  if (batch) {
    clean(dir, INTEGRATION);
    if (git(dir, "rev-parse", "--verify", "HEAD^{commit}").trim() !== candidate) stop("Integration candidate changed before verification");
  }
  previous(repo, dir, from);
  judge(repo, dir, name, ["--base", from, ...(test ? ["--test"] : [])], `합친 결과가 검증에 실패함. ${INTEGRATION}은(는) 바뀌지 않음`, candidate || undefined);
  if (batch) {
    claim(repo, () => {
      clean(dir, INTEGRATION);
      if (git(dir, "rev-parse", "--verify", "HEAD^{commit}").trim() !== candidate) stop("Integration candidate changed during verification");
      batch.recheck();
      assertIntegrationDetached(repo);
      batch.publish(candidate);
    });
  } else git(repo.main, "update-ref", "-m", `harness: ${name}`, `refs/heads/${INTEGRATION}`, ref(dir, "HEAD"), from);
}

/** 통합 폴더에서 verify를 돌리고, 어느 커밋에서 무엇이 돌았는지 남긴다. */
function judge(repo, dir, name, args, title, candidate) {
  const log = join(repo.dir, `${name}.log`);
  const sha = candidate ?? ref(dir, "HEAD");
  const proof = proofOf(repo, sha);
  mkdirSync(dirname(proof), { recursive: true });
  if (candidate) rmSync(proof, { force: true });
  const r = run(process.execPath, [join(dir, "scripts/harness/verify.mjs"), "--evidence", proof, ...args], dir);
  writeFileSync(log, r.out + r.err);
  const tail = r.out.split("\n").filter((l) => /^(FAIL|미실행|환경 문제|통과|규칙 검사|테스트:|  \S)/.test(l)).slice(-25).join("\n");
  if (r.code === 4) throw new Outside(`테스트가 환경 문제로 시작하지 못해 판정하지 않음. ${INTEGRATION}은(는) 바뀌지 않음. 네트워크나 디스크를 고친 뒤 같은 명령을 다시 실행할 것\n${tail}\n전체 기록: ${log}`);
  if (r.error || (r.code !== 0 && r.code !== 3)) stop(`${title}\n${tail}\n전체 기록: ${log}`);
  if (candidate) {
    const failure = `${title}\n${tail}\n전체 기록: ${log}`;
    let p;
    try {
      p = proven(repo, candidate);
    } catch {
      stop(failure);
    }
    if (p?.sha !== candidate || p.base !== args[args.indexOf("--base") + 1] || p.dirty !== false ||
        p.rules !== "pass" || !p.suites || typeof p.suites !== "object" || Array.isArray(p.suites)) stop(failure);
    const suites = Object.entries(p.suites);
    if (r.code === 3) {
      const unrun = suites.filter(([, s]) => s?.state === "unrun").map(([name, s]) => `  ${name}: ${s.why}`);
      stop(`${failure}\n바뀐 곳에 걸리지만 돌지 않은 테스트가 있어 반영하지 않음:\n${unrun.join("\n")}`);
    }
    if (suites.some(([, s]) => s?.state !== "pass")) stop(failure);
  }
  console.log(tail);
}
const proofOf = (repo, sha) => join(repo.dir, "evidence", `${sha}.json`);
const proven = (repo, sha) => (existsSync(proofOf(repo, sha)) ? JSON.parse(readFileSync(proofOf(repo, sha), "utf8")) : null);

/** 전체를 돌렸고 실패가 없었나. 돌지 못한 묶음은 land가 따로 본다. */
const clear = (p) => p?.all && !p.dirty && p.rules === "pass" && Object.values(p.suites).every((s) => s.state === "pass" || s.state === "unrun");

/** 하네스를 고친 작업은 고치기 전의 검사로도 잰다. 자기를 막는 검사를 느슨하게 고쳐 통과할 수 없게 한다. */
function previous(repo, dir, from) {
  if (!git(dir, "diff", "--name-only", from, "HEAD", "--", "scripts/harness").trim()) return;
  if (!git(dir, "show", `${from}:scripts/harness/verify.mjs`).includes("root: {")) return console.log("이전 하네스가 다른 폴더를 검사하지 못하는 판이라 이전 검사로는 재지 않음");
  const old = join(repo.dir, "previous");
  rmSync(old, { recursive: true, force: true });
  mkdirSync(join(old, "scripts/harness"), { recursive: true });
  for (const f of git(dir, "ls-tree", "-r", "--name-only", "-z", from, "--", "scripts/harness").split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(old, f)), { recursive: true });
    writeFileSync(join(old, f), git(dir, "show", `${from}:${f}`));
  }
  const r = run(process.execPath, [join(old, "scripts/harness/verify.mjs"), "--root", dir, "--base", from], dir);
  rmSync(old, { recursive: true, force: true });
  // 지금 검사로도 실패하면 이어지는 judge가 알린다.
  if (r.code === 0 || run(process.execPath, [join(dir, "scripts/harness/verify.mjs"), "--base", from], dir).code !== 0) return;
  const why = (r.out + r.err).split("\n").filter((l) => /^(FAIL|실행 불가|  \S)/.test(l)).slice(0, 15).join("\n");
  if (trailers(dir, from, APPROVED).includes("scripts/harness/")) return console.log(`고치기 전의 검사로는 실패하지만 사용자가 승인한 변경임\n${why}`);
  stop(`하네스를 고치기 전의 검사로는 실패함\n${why}\n검사를 바꾸는 것이 목적이면 사용자 승인을 받아 커밋 메시지 끝에 "${APPROVED}: scripts/harness/"를 적을 것`);
}

/** 통합 브랜치의 지금 커밋에서 테스트 전부를 돌린다. merge는 바뀐 파일에 걸리는 테스트만 돌리기 때문이다. */
function full(repo, trunk) {
  const dir = integration(repo, repo.tip());
  judge(repo, dir, "full", ["--all", "--base", git(repo.main, "merge-base", trunk, INTEGRATION).trim()], `전체 검사에 실패함. ${trunk}이(가) 원래 실패하던 것인지는 그 커밋에서 verify.mjs --all로 확인할 것`);
}
const trunkOf = (repo) => JSON.parse(readFileSync(join(repo.dir, "config.json"), "utf8")).trunk;

/** 반영하려는 바로 그 커밋에 전체 검사 기록이 있고, 바뀐 곳에 걸리는 테스트가 모두 돌았는지 본다. */
function complete(repo, trunk, accepted) {
  const lack = () => {
    const p = proven(repo, repo.tip());
    if (!p?.all || p.dirty || p.rules !== "pass") return null;
    return Object.entries(p.suites).filter(([name, s]) => s.state !== "pass" && !(s.state === "unrun" && (!s.touched || accepted.includes(name)))).map(([name, s]) => `${name}: ${s.why}`);
  };
  if (lack()?.length !== 0) full(repo, trunk);
  const left = lack() ?? stop(`전체 검사가 끝났지만 그 커밋의 기록으로 쓸 수 없음. 테스트가 통합 폴더에 추적되지 않는 파일을 남겼는지 확인할 것: ${join(repo.lanes, "_integration")}`);
  if (left.length) stop(`바뀐 곳에 걸리지만 돌지 않은 테스트가 있어 반영하지 않음:\n  ${left.join("\n  ")}\n돌릴 수 있게 하거나, 사용자가 확인하고 넘기기로 했으면 --accept-unrun ${left.map((l) => l.split(":")[0]).join(",")}`);
}

/** 원래 브랜치에 새 커밋이 생겼으면 먼저 통합 브랜치에 합친다. */
function absorb(repo, test) {
  const trunk = trunkOf(repo);
  if (git(repo.main, "rev-list", "--count", `${INTEGRATION}..refs/heads/${trunk}`).trim() === "0") return trunk;
  console.log(`${trunk}의 새 커밋을 ${INTEGRATION}에 합침`);
  integrate(repo, "trunk", test, (dir) => {
    run("git", ["merge", "--no-ff", "--no-commit", `refs/heads/${trunk}`], dir);
    const left = settle(dir);
    if (left.length) stop(`${trunk}와 ${INTEGRATION}이(가) 충돌함: ${left.join(", ")}\n${trunk}에서 git merge ${INTEGRATION}으로 풀고 커밋할 것`);
    if (!ref(dir, "MERGE_HEAD")) stop(`${trunk}를 합치지 못함`);
    regenerate(dir);
    git(dir, "commit", "-q", "-m", `Merge ${trunk} into ${INTEGRATION}`);
  });
  return trunk;
}

/** 브랜치 내용을 refs/lanes/에 남기고 작업 폴더와 상태를 치운다. 폴더에 커밋하지 않은 변경이 있으면 false. */
function retire(repo, id, kind, reviewedSha) {
  const dir = pathOf(repo, id);
  const branch = `refs/heads/lane/${id}`;
  const sha = reviewedSha ? git(repo.main, "rev-parse", "--verify", `${branch}^{commit}`).trim() : ref(repo.main, branch);
  if (reviewedSha && sha !== reviewedSha) return false;
  if (reviewedSha) {
    folder(repo, id);
    git(repo.main, "worktree", "remove", dir);
    git(repo.main, "update-ref", `refs/lanes/${kind}/${id}/${sha.slice(0, 12)}`, sha);
    git(repo.main, "update-ref", "-d", branch, sha);
    rmSync(stateFile(repo, id), { force: true });
    return true;
  }
  if (isTree(dir)) {
    const r = run("git", ["worktree", "remove", dir], repo.main); // --force 없이: 바뀐 파일이 있으면 git이 거부한다
    if (r.code !== 0 && isTree(dir) && git(dir, "status", "--porcelain").trim()) return false;
  }
  aside(repo, dir); // 빌드가 돌고 있으면 폴더가 덜 지워진 채 남는다
  git(repo.main, "worktree", "prune");
  if (sha) {
    git(repo.main, "update-ref", `refs/lanes/${kind}/${id}/${sha.slice(0, 12)}`, sha);
    git(repo.main, "branch", "-q", "-D", `lane/${id}`);
  }
  rmSync(stateFile(repo, id), { force: true });
  return true;
}

/** 합친 작업을 치운다. 합치는 동안 새 커밋이나 변경이 생겼으면 지우지 않고 이어서 할 작업으로 돌린다. */
function finish(repo, lane, batch = false) {
  claim(repo, () => {
    if (batch) {
      const current = need(repo, lane.id);
      if (JSON.stringify(current) !== JSON.stringify(lane) || !retire(repo, lane.id, "merged", lane.sha)) {
        stop(`${lane.id} is published but its state changed. Review the worktree before cleanup`);
      }
      return;
    }
    const tip = ref(repo.main, `refs/heads/lane/${lane.id}`);
    if ((!tip || tip === lane.sha) && retire(repo, lane.id, "merged")) return;
    put(repo, need(repo, lane.id), { state: "working", sha: undefined, note: "합친 뒤에 생긴 변경이 남아 있음. 필요하면 커밋하고 sync, ready를 다시 하고, 필요 없으면 drop" });
    console.log(`${lane.id}에 합쳐지지 않은 새 변경이 있어 작업 폴더를 남김`);
  });
}

const reviewers = ["adversarial-review-fix-1", "adversarial-review-fix-2"];
const nonblank = (value) => typeof value === "string" && value.trim().length > 0;

// 실제 독립 검토 여부는 조정자가 확인한다. 여기서는 보고서와 기록의 일치만 검증한다.
function readReview(repo, { reviewer, sha, verdict, evidence }, base) {
  if (!reviewers.includes(reviewer) || verdict !== "PASS" || !nonblank(evidence)) stop("--reviewer <ID> --verdict PASS --evidence <JSON 파일>가 필요함");
  let file, bytes, data;
  try {
    file = realpathSync.native(resolve(base, evidence));
    if (!statSync(file).isFile()) stop("일반 파일이 아님");
    bytes = readFileSync(file);
    data = JSON.parse(bytes);
  } catch {
    stop("검토 증거는 로컬 JSON 보고서여야 함");
  }
  if (data?.sha !== sha || data.reviewer !== reviewer || data.verdict !== verdict || !nonblank(data.sessionId) || !nonblank(data.summary)) {
    stop("검토 보고서의 SHA, 검토자, PASS, sessionId 또는 summary가 올바르지 않음");
  }
  return { reviewer, sha, verdict, evidence: relative(repo.main, file), sessionId: data.sessionId.trim(), digest: createHash("sha256").update(bytes).digest("hex") };
}

function distinct(reviews) {
  for (const key of ["reviewer", "sessionId", "evidence"]) {
    if (new Set(reviews.map((r) => r[key])).size !== reviews.length) stop("중복 검토자 또는 검토 증거 (sessionId, 경로)");
  }
}

function assertReady(repo, lane) {
  if (lane.state !== "ready") stop(`${lane.id}은(는) 아직 ready가 아님 (${lane.state})`);
  if (!lane.sha || ref(repo.main, `refs/heads/lane/${lane.id}`) !== lane.sha) stop(`${lane.id}에 ready 뒤의 커밋이 있음. ready를 다시 실행할 것`);
}

function review(repo, id, values) {
  if (realpathSync.native(git(process.cwd(), "rev-parse", "--show-toplevel").trim()) !== realpathSync.native(repo.main)) stop("review는 조정자가 원래 작업 폴더에서 실행할 것");
  claim(repo, () => {
    const lane = need(repo, id);
    assertReady(repo, lane);
    if (values.sha !== lane.sha) stop(`검토 SHA가 ready SHA와 다름: ${lane.sha}`);
    const report = readReview(repo, values, process.cwd());
    const reviews = [...(lane.reviews ?? []), { ...report, recordedAt: new Date().toISOString() }];
    distinct(reviews);
    put(repo, lane, { reviews });
  });
  console.log(`${id} ${values.sha} 검토 PASS 기록: ${values.reviewer}`);
}

function reviewTrailers(repo, lane) {
  const reviews = lane.reviews ?? [];
  if (reviews.length !== reviewers.length || reviews.some((r) => r?.sha !== lane.sha)) {
    stop(`${lane.id}의 ready SHA ${lane.sha}에 독립 검토 PASS 2건이 필요함. 조정자가 review로 기록할 것`);
  }
  distinct(reviews);
  return reviews.map((r) => {
    const report = readReview(repo, r, repo.main);
    if (report.digest !== r.digest || report.sessionId !== r.sessionId || report.evidence !== r.evidence) stop("기록 후 검토 증거가 변경됨");
    return `Lane-Review: ${JSON.stringify(r)}`;
  });
}

function squashMessage(repo, lane, from, reviews) {
  const own = `${from}..${lane.sha}`;
  const carried = [APPROVED, REMOVED, "Co-Authored-By"].flatMap((key) => [...new Set(git(repo.main, "log", `--format=%(trailers:key=${key})`, own).split("\n").filter(Boolean))]);
  const label = lane.id.replace(/^GH-/, "#");
  const subject = lane.title.includes(label) ? lane.title : `${lane.title} (${label})`;
  const commits = git(repo.main, "log", "--reverse", "--no-merges", "--format=- %s", own).trim();
  const widened = lane.widened?.length ? `\nWidened scope: ${lane.widened.join(", ")}\n` : "";
  const footer = [`Lane: ${lane.id} ${lane.sha}`, ...reviews, ...carried].join("\n");
  return `${subject}\n\n${commits}\n${widened}\n${footer}`;
}

function merge(repo, id, test) {
  locked(repo, "merge", 0, () => {
    const lane = need(repo, id);
    // 합친 직후 꺼졌다면 정리만 남았다.
    const trailer = `Lane: ${id} ${lane.sha}`;
    if (lane.sha && git(repo.main, "log", "-F", `--grep=${trailer}`, "--format=%h", INTEGRATION).trim()) {
      console.log(`${id}은(는) 이미 합쳐져 있어 작업 폴더만 정리함`);
      return finish(repo, lane);
    }
    assertReady(repo, lane);
    checkScope(repo, lane);
    clean(folder(repo, id), id);
    const reviews = reviewTrailers(repo, lane);
    checkScope(repo, lane, lane.sha);
    absorb(repo, test);
    // 아래는 모두 ready 때의 커밋만 본다. 그 뒤에 생긴 커밋은 들어가지 않는다.
    checkScope(repo, lane, lane.sha);
    const message = squashMessage(repo, lane, INTEGRATION, reviews);
    try {
      integrate(repo, id, test, (dir) => {
        run("git", ["merge", "--squash", lane.sha], dir);
        const left = settle(dir);
        if (left.length) stop(`${id}이(가) 먼저 합쳐진 작업과 충돌함: ${left.join(", ")}\n${id} 작업 폴더에서 sync ${id}로 풀고 ready를 다시 할 것`);
        regenerate(dir);
        if (run("git", ["diff", "--cached", "--quiet"], dir).code === 0) stop(`${id}을(를) 합쳐도 바뀌는 것이 없음`);
        git(dir, "commit", "-q", "-m", message);
      });
    } catch (e) {
      if (!(e instanceof Outside)) update(repo, id, (l) => (l.sha === lane.sha && l.state === "ready" ? { state: "returned", note: [e.message.split("\n")[0], ...e.message.split("\n").slice(1).filter((l, i, all) => (all.some((x) => /^FAIL /.test(x)) ? /^FAIL /.test(l) : i === 0))].join(" / ") } : {}));
      throw e;
    }
    console.log(`${id} 합침: ${git(repo.main, "log", "-1", "--format=%h %s", INTEGRATION).trim()}`);
    finish(repo, lane);
  });
}

const INVENTORY = "docs/prd/INVENTORY.md";
const batchProtected = /^(?:scripts\/(?:harness|ci)(?:\/|$)|\.github(?:\/|$)|docs\/prd\/gen_inventory\.py$)/;

// Raw tree deltas retain object IDs and modes, including deletions and type changes.
function batchDelta(dir, from, to) {
  const raw = git(dir, "diff-tree", "-r", "--no-commit-id", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z", from, to, "--");
  const entries = raw ? raw.slice(0, -1).split("\0") : [];
  const paths = new Map();
  for (let i = 0; i < entries.length; i += 2) {
    const [change, path] = [entries[i], entries[i + 1]];
    if (!change.startsWith(":") || !path || paths.has(path)) stop("Invalid Git tree delta");
    const [oldMode, newMode] = change.slice(1).split(" ", 2);
    if (oldMode === "160000" || newMode === "160000") stop(`Batch merge cannot safely restore or verify gitlink changes at ${path}`);
    paths.set(path, change);
  }
  return paths;
}

function assertBatchDelta(dir, from, to, expected) {
  const actual = batchDelta(dir, from, to);
  actual.delete(INVENTORY);
  if (actual.size !== expected.size || [...expected].some(([path, change]) => actual.get(path) !== change)) {
    stop("Integration changes do not match the reviewed file results");
  }
}

function mergeBatch(repo, ids) {
  locked(repo, "merge", 0, () => {
    const integrationRef = `refs/heads/${INTEGRATION}`;
    const commitAt = (name) => git(repo.main, "rev-parse", "--verify", `${name}^{commit}`).trim();
    const from = commitAt(integrationRef);
    const trunk = trunkOf(repo);
    if (!nonblank(trunk)) stop("Missing integration trunk configuration");
    const trunkRef = `refs/heads/${trunk}`;
    git(repo.main, "check-ref-format", trunkRef);
    if (trunkRef === integrationRef) stop("Trunk and integration must use separate refs");
    const trunkSha = commitAt(trunkRef);
    const requireTrunk = () => {
      if (trunkOf(repo) !== trunk || git(repo.main, "rev-list", "--count", `${from}..${trunkSha}`).trim() !== "0") {
        stop("Trunk must already be an ancestor of the integration tip. Integrate trunk before batching");
      }
    };
    requireTrunk();
    const { issues, shared } = plans(repo, from);
    const combined = new Map();
    const checkReady = (lane) => {
      assertReady(repo, lane);
      const dir = folder(repo, lane.id);
      if (git(dir, "rev-parse", "--verify", "HEAD^{commit}").trim() !== lane.sha) stop(`${lane.id} worktree HEAD changed`);
      clean(dir, lane.id);
      return reviewTrailers(repo, lane);
    };
    const lanes = ids.map((id) => {
      const lane = need(repo, id);
      if (lane.id !== id) stop(`Invalid lane state for ${id}`);
      if (lane.sha && git(repo.main, "log", "--format=%H", "-F", `--grep=Lane: ${id} ${lane.sha}`, from).trim()) {
        stop(`${id} is already published. Run merge ${id} to finish cleanup`);
      }
      const issue = issues.get(id);
      if (!issue?.listed || !issue.scope.length || issue.done || issue.closedPending || issue.githubState === "CLOSED" || issue.blocked || issue.outside) {
        stop(`${id} is closed, blocked, or unavailable for integration`);
      }
      const lack = missing(issues, issue.hard);
      if (lack.length) stop(`${id} has unfinished hard dependencies: ${lack.join(", ")}`);
      const reviews = checkReady(lane);
      const scopeContext = { from, shared, issue };
      checkScope(repo, lane, undefined, scopeContext);
      const { files: committed } = checkScope(repo, lane, lane.sha, scopeContext);
      const bases = git(repo.main, "merge-base", "--all", from, lane.sha).trim().split("\n");
      if (bases.length !== 1 || !bases[0]) stop(`${id} needs a unique integration merge base`);
      const base = bases[0];
      const delta = batchDelta(repo.main, base, lane.sha);
      if (delta.size !== committed.length || committed.some((path) => !delta.has(path))) {
        stop(`${id} batch paths do not match scope-checked committed paths`);
      }
      if ([...delta.keys()].some((path) => batchProtected.test(path))) stop(`${id} changes harness or CI files. Use individual merge`);
      delta.delete(INVENTORY);
      const paths = [...delta.keys()];
      if (!paths.length) stop(`${id} has no reviewed changes outside the generated inventory`);
      if (git(repo.main, "--literal-pathspecs", "rev-list", "--full-history", "-1", `${base}..${from}`, "--", ...paths).trim()) {
        stop(`${id} changes paths touched since its merge base. Sync and review again`);
      }
      for (const [path, change] of delta) {
        if ([...combined.keys()].some((other) => other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) {
          stop(`${id} overlaps another batch lane at ${path}`);
        }
        combined.set(path, change);
      }
      return { lane, delta, paths, message: squashMessage(repo, lane, from, reviews), reviews };
    });

    integrate(repo, "merge-batch", true, (dir) => {
      let parent = git(dir, "rev-parse", "--verify", "HEAD^{commit}").trim();
      if (parent !== from) stop("Integration worktree is at the wrong base");
      clean(dir, INTEGRATION);
      for (const { lane, delta, paths, message } of lanes) {
        git(dir, "--literal-pathspecs", "restore", `--source=${lane.sha}`, "--staged", "--worktree", "--", ...paths);
        regenerate(dir);
        git(dir, "commit", "-q", "--cleanup=verbatim", "-m", message);
        const head = git(dir, "rev-parse", "--verify", "HEAD^{commit}").trim();
        if (git(dir, "log", "-1", "--format=%P", head).trim() !== parent || git(dir, "log", "-1", "--format=%B", head).trimEnd() !== message.trimEnd()) {
          stop(`${lane.id} squash commit parent or message changed`);
        }
        assertBatchDelta(dir, parent, head, delta);
        clean(dir, INTEGRATION);
        parent = head;
      }
      assertBatchDelta(dir, from, parent, combined);
      return parent;
    }, {
      from,
      recheck: () => {
        for (const { lane, reviews } of lanes) {
          const current = need(repo, lane.id);
          if (JSON.stringify(current) !== JSON.stringify(lane) || JSON.stringify(checkReady(current)) !== JSON.stringify(reviews)) {
            stop(`${lane.id} state or reviews changed during integration`);
          }
        }
        requireTrunk();
      },
      publish: (candidate) => {
        const input = [
          "start",
          `verify ${trunkRef} ${trunkSha}`,
          ...lanes.map(({ lane }) => `verify refs/heads/lane/${lane.id} ${lane.sha}`),
          `update ${integrationRef} ${candidate} ${from}`,
          "prepare",
          "commit",
          "",
        ].join("\n");
        const result = run("git", ["update-ref", "--stdin", "-m", "harness: merge-batch"], repo.main, { input });
        if (result.error || result.code !== 0) stop(`Batch publication failed: ${(result.error?.message ?? result.err).trim()}`);
      },
    });
    console.log(`Batch merged: ${ids.join(", ")}`);
    for (const { lane } of lanes) finish(repo, lane, true);
  });
}

function drop(repo, id) {
  claim(repo, () => {
    need(repo, id);
    const dir = pathOf(repo, id);
    // 충돌을 풀던 중이어도 되돌리지 않고 지금 모습 그대로 커밋해 남긴다.
    if (isTree(dir) && (ref(dir, "MERGE_HEAD") || git(dir, "status", "--porcelain").trim())) {
      folder(repo, id);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "--no-verify", "--allow-empty", "-m", `Unfinished work on ${id}`);
    }
    if (!retire(repo, id, "dropped")) stop(`${id}의 파일이 지금 바뀌고 있음. 작업자를 멈춘 뒤 다시 할 것`);
  });
  console.log(`${id}을(를) 접음. 내용은 git for-each-ref refs/lanes/dropped/${id}에서 찾을 수 있음`);
}

function land(repo, test, accepted) {
  if (!repo.tip()) stop("통합 브랜치가 없음");
  locked(repo, "merge", 0, () => {
    const trunk = absorb(repo, test);
    if (run("git", ["symbolic-ref", "--short", "-q", "HEAD"], repo.main).out.trim() !== trunk) stop(`원래 폴더(${repo.main})에서 ${trunk}를 체크아웃한 뒤 실행할 것`);
    // 추적하지 않는 파일은 막지 않는다. 덮어쓸 파일이 있으면 git merge가 스스로 거부한다.
    if (git(repo.main, "status", "--porcelain", "-uno").trim()) stop(`${trunk}에 커밋하지 않은 변경이 있음: ${repo.main}`);
    const list = git(repo.main, "log", "--oneline", `${trunk}..${INTEGRATION}`).trim();
    if (!test) console.log("전체 검사 없이 반영함 (--no-test)");
    else if (list) complete(repo, trunk, accepted);
    git(repo.main, "merge", "-q", "--ff-only", INTEGRATION);
    console.log(list ? `${trunk}에 반영함 (푸시는 하지 않음):\n${list}` : "반영할 것이 없음");
    remind(plans(repo).issues);
  });
}
function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { max: { type: "string", default: "4" }, all: { type: "boolean" }, title: { type: "string" }, why: { type: "string" }, "no-test": { type: "boolean" }, approved: { type: "boolean" }, "accept-unrun": { type: "string", default: "" }, sha: { type: "string" }, reviewer: { type: "string" }, verdict: { type: "string" }, evidence: { type: "string" }, "explicit-scope": { type: "boolean" } },
  });
  const [cmd, rawId, path] = positionals;
  if (values["explicit-scope"] && cmd !== "start") stop("--explicit-scope는 start에서만 사용할 수 있음");
  if (values["explicit-scope"] && positionals.length !== 2) stop("사용법: start <ID> --explicit-scope");
  if (cmd === "widen" && positionals.length > 3) stop("Usage: widen <ID> <path>");
  if (cmd === "merge-batch") {
    const ids = positionals.slice(1);
    if (values["no-test"]) stop("merge-batch requires tests. Remove --no-test");
    if (ids.length < 2 || ids.some((id) => !LANE_ID.test(id) || canonical(id) !== id)) {
      stop("Usage: merge-batch <ID> <ID> ... (at least two distinct canonical lane IDs)");
    }
    if (new Set(ids).size !== ids.length) stop("Duplicate lane IDs in merge-batch");
    return mergeBatch(open(process.cwd()), ids);
  }
  const repo = open(process.cwd());
  const max = Number(values.max);
  if (!Number.isInteger(max) || max < 1) stop("--max는 1 이상의 정수");
  const test = !values["no-test"];
  const id = rawId && canonical(rawId);
  const withId = { start: () => start(repo, id, values["explicit-scope"]), resume: () => resume(repo, id), widen: () => widen(repo, id, path, values.approved), sync: () => sync(repo, id), scope: () => scope(repo, id), ready: () => ready(repo, id, values.title), review: () => review(repo, id, values), merge: () => merge(repo, id, test), drop: () => drop(repo, id),
    hold: () => {
      if (!values.why) stop('--why "결정이 필요한 내용"이 필요함');
      claim(repo, () => put(repo, need(repo, id), { state: "hold", note: values.why }));
      console.log(`${id} 멈춤`);
    } };
  if (cmd === "plan") return plan(repo, max, values.all);
  if (cmd === "status") return status(repo);
  if (cmd === "land") return land(repo, test, values["accept-unrun"].split(",").map((s) => s.trim()));
  if (cmd === "full") {
    claim(repo, () => init(repo));
    return locked(repo, "merge", 0, () => full(repo, trunkOf(repo)));
  }
  if (!Object.hasOwn(withId, cmd ?? "")) stop("사용법: plan | start | resume | status | widen | sync | scope | ready | review | hold | merge | merge-batch | drop | full | land (파일 머리말 참고)");
  if (!LANE_ID.test(id ?? "")) stop(`이슈 ID가 필요함: ${cmd} M2-05a`);
  return withId[cmd]();
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (e) {
    console.error(e instanceof Stop ? e.message : `실행 실패: ${e.message}`);
    process.exitCode = e instanceof Stop ? 1 : 2;
  }
}
