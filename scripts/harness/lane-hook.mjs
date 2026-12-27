#!/usr/bin/env node
// Claude Code PreToolUse 훅: 작업 폴더(.lanes/<ID>)에서 그 이슈의 쓰기 범위를 벗어난 편집을 막는다.
// 셸로 고친 파일은 여기서 보지 못하지만 ready와 merge가 같은 범위로 다시 검사한다.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { git } from "./checks.mjs";
import { LIST } from "./issues.mjs";
import { mayTouch, together } from "./scopes.mjs";

const deny = (reason) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const real = (p) => {
    try { return realpathSync(p); } catch { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return p; } }
  };
  const path = target && real(resolve(input.cwd ?? ".", target)).replaceAll("\\", "/");
  const hit = path?.match(/^(.*)\/\.lanes\/([^/]+)\/(.+)$/);
  if (hit) {
    const [, root, id, file] = hit;
    if (id === "_integration") deny("통합 폴더는 parallel.mjs merge만 고칩니다. 이슈 작업 폴더에서 고치세요.");
    else {
      const state = join(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "rete-lanes", `${id}.json`);
      const lane = existsSync(state) && JSON.parse(readFileSync(state, "utf8"));
      if (lane && !mayTouch(lane, together(JSON.parse(readFileSync(join(root, ".lanes", id, LIST), "utf8"))), file)) deny(`${file}은(는) ${id}의 쓰기 범위 밖입니다. 꼭 필요하면 node scripts/harness/parallel.mjs widen ${id} <경로>로 넓히세요. 다른 작업이 쓰는 경로면 거부됩니다. 현재 범위: ${lane.scope.join(", ")}`);
    }
  } else if (path && input.agent_type === "lane-worker") {
    // 저장소 밖의 임시 파일은 막지 않는다.
    const main = git(input.cwd ?? ".", "worktree", "list", "--porcelain").match(/^worktree (.+)$/m)[1];
    if (path.startsWith(`${main}/`)) deny("lane-worker는 맡은 작업 폴더(.lanes/<ID>) 안의 파일만 고칩니다.");
  }
} catch (e) {
  console.log(JSON.stringify({ systemMessage: `쓰기 범위를 확인하지 못했습니다: ${e.message}` }));
}
