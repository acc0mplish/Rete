#!/usr/bin/env node
// Manual refresh: node scripts/harness/sync-github.mjs
// Reads GitHub issues through gh and updates only the local snapshot. Review and commit it separately.
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LIST, parse } from "./issues.mjs";

const REPO = "acc0mplish/Rete";

// Fetch each page once. An incomplete response must not replace the last good snapshot.
function githubReader() {
  const rows = execFileSync("gh", [
    "api", "--paginate", `repos/${REPO}/issues?state=all&per_page=100`,
    "--jq", ".[] | select(.pull_request == null) | [.number, .state] | @tsv",
  ], { encoding: "utf8", timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
  const results = new Map();
  for (const line of rows.trim().split(/\r?\n/)) {
    const [id, state] = line.split("\t");
    const number = Number(id);
    if (!Number.isSafeInteger(number) || results.has(number) || !["open", "closed"].includes(state)) {
      throw new Error("GitHub 이슈 목록의 응답 형식 또는 중복 번호 확인 필요");
    }
    results.set(number, { number, state: state.toUpperCase() });
  }
  return (number) => results.get(number);
}

export function pullStates(issues, read = githubReader()) {
  const numbers = [...new Set([...issues.values()].filter((it) => it.github && !it.of).map((it) => Number(it.github)))].sort((a, b) => a - b);
  const states = {};
  for (const number of numbers) {
    const issue = read(number);
    if (issue?.number !== number || (issue.state !== "OPEN" && issue.state !== "CLOSED")) {
      throw new Error(`GitHub #${number}: 번호 또는 상태 응답 오류`);
    }
    states[number] = issue.state;
  }
  return states;
}

export function syncGithub(root, read) {
  const path = join(root, LIST);
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error(`${LIST}: 일반 파일 필요`);
  const original = readFileSync(path, "utf8");
  const { issues } = parse(root);
  const githubStates = pullStates(issues, read);
  if (!Object.keys(githubStates).length) throw new Error("GitHub에 매핑된 이슈 없음");
  const catalog = JSON.parse(original);
  const output = `${JSON.stringify({ ...catalog, githubStates }, null, 2)}\n`;
  const verifyUnchanged = () => {
    if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== original) {
      throw new Error(`${LIST}: 조회 중 카탈로그가 변경됨. 다시 실행할 것`);
    }
  };
  verifyUnchanged();
  if (output === original) return Object.keys(githubStates).length;

  const dir = mkdtempSync(join(dirname(path), ".sync-github-"));
  const staged = join(dir, "issues.json");
  try {
    writeFileSync(staged, output, { mode: info.mode & 0o777 });
    chmodSync(staged, info.mode & 0o777);
    verifyUnchanged();
    renameSync(staged, path);
  } finally {
    try {
      unlinkSync(staged);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } finally {
      rmdirSync(dir);
    }
  }
  return Object.keys(githubStates).length;
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    if (process.argv.length !== 2) throw new Error("사용법: node scripts/harness/sync-github.mjs");
    const count = syncGithub(resolve(dirname(script), "../.."));
    console.log(`GitHub 이슈 ${count}건 상태 조회. ${LIST}의 변경 사항을 검토한 뒤 커밋할 것.`);
  } catch (error) {
    console.error(`실행 실패: ${error.message}`);
    process.exitCode = 2;
  }
}
