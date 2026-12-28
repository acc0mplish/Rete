import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const clientRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

test("client TypeScript project includes the management console", () => {
  const typescriptRoot = dirname(require.resolve("typescript/package.json"));
  const tsc = resolve(typescriptRoot, "bin/tsc");
  const output = execFileSync(process.execPath, [tsc, "--listFilesOnly", "-p", "tsconfig.json"], {
    cwd: clientRoot,
    encoding: "utf8",
  });
  const files = new Set(output.trim().split(/\r?\n/).map((file) => resolve(clientRoot, file)));

  for (const file of [
    "management/main.tsx",
    "management/inventory.ts",
    "src/components/management/ManagementShell.tsx",
  ]) {
    assert.ok(files.has(resolve(clientRoot, file)), `${file} is missing from the client TypeScript project`);
  }
});
