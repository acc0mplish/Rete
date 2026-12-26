#!/usr/bin/env node
// Claude Code Stop 훅: 작업을 끝내기 전에 PRD 규칙 검사를 돌리고, 위반이 있으면 한 번 되돌려 보낸다.
// 같은 차례에서 두 번 막지 않는다(stop_hook_active). 훅 자체의 문제로는 작업을 막지 않고 화면에 알린다.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baseCommit, changedFiles, quick, repoRoot, report } from "./checks.mjs";

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input.stop_hook_active) {
    const root = repoRoot(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
    // 세션이 다른 저장소로 옮겨 갔으면 할 일이 없다.
    const rete = existsSync(join(root, "scripts/harness/issues.json")) && existsSync(join(root, "scripts/ci/run_gates.py"));
    const base = rete && baseCommit(root);
    if (rete && changedFiles(root, base).length) {
      const failed = report(quick(root, base));
      if (failed) {
        const reason = `PRD 규칙 검사 실패. 원인을 고치거나, 고칠 수 없으면 이유를 사용자에게 알린다.\n${failed}\n다시 확인: node scripts/harness/verify.mjs`;
        console.log(JSON.stringify({ decision: "block", reason: reason.slice(0, 8000) }));
      }
    }
  }
} catch (e) {
  console.log(JSON.stringify({ systemMessage: `PRD 규칙 검사를 돌리지 못했습니다: ${e.message}` }));
}
