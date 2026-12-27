import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "./issues.mjs";

export function auditCatalog(root, rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length >= 1000) {
    throw new Error("열린 이슈 스냅샷은 1~999건의 배열이어야 합니다.");
  }
  const remoteOpen = new Set();
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.number) || row.number <= 0 ||
        typeof row.title !== "string" || !row.title.trim() || remoteOpen.has(row.number)) {
      throw new Error("열린 이슈 스냅샷에 잘못된 번호, 제목 또는 중복 번호가 있습니다.");
    }
    remoteOpen.add(row.number);
  }

  const { issues, list } = parse(root);
  const mapped = new Set();
  for (const issue of issues.values()) {
    const number = Number(issue.github);
    if (!issue.of && Number.isSafeInteger(number) && number > 0) mapped.add(number);
  }
  const localOpen = new Set(Object.entries(list.githubStates ?? {})
    .filter(([, state]) => state === "OPEN")
    .map(([number]) => Number(number)));
  const ascending = (a, b) => a - b;
  const remoteNumbers = [...remoteOpen].sort(ascending);
  return {
    missing: remoteNumbers.filter((number) => !mapped.has(number)),
    stale: [...localOpen].filter((number) => !remoteOpen.has(number)).sort(ascending),
    untracked: remoteNumbers.filter((number) => mapped.has(number) && !localOpen.has(number)),
  };
}

const isMain = import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)));

if (isMain) {
  if (process.argv.length !== 3) {
    console.error("사용법: node scripts/harness/catalog-audit.mjs <snapshot.json>");
    process.exitCode = 2;
  } else {
    try {
      const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
      const result = auditCatalog(process.cwd(), rows);
      console.log(JSON.stringify(result));
      process.exitCode = Object.values(result).some((numbers) => numbers.length > 0) ? 1 : 0;
    } catch {
      console.error("실행 실패: 열린 이슈 스냅샷 또는 로컬 카탈로그를 확인하세요.");
      process.exitCode = 2;
    }
  }
}
