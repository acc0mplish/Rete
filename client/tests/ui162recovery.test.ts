import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLIENTS_ROUTE, RECOVERY_PATH, RECOVERY_RETURN_KEY, RECOVERY_RETURN_MAX_AGE_MS,
  consumeRecoveryReturn, shouldReturnToRecovery,
} from "../management/workspace/recoveryReturn.ts";

const build = fileURLToPath(new URL("../management/build.mjs", import.meta.url));

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key: string) { return values.get(key) ?? null; },
    removeItem(key: string) { values.delete(key); },
  };
}

test("recovery return marker is single-use, bounded and safe when storage is unavailable", () => {
  const now = 1_800_000_000_000;
  const fresh = storage({ [RECOVERY_RETURN_KEY]: String(now - 1000) });
  assert.equal(consumeRecoveryReturn(fresh, now), true);
  assert.equal(fresh.values.has(RECOVERY_RETURN_KEY), false);
  assert.equal(consumeRecoveryReturn(fresh, now), false);

  const stale = storage({ [RECOVERY_RETURN_KEY]: String(now - RECOVERY_RETURN_MAX_AGE_MS - 1) });
  assert.equal(consumeRecoveryReturn(stale, now), false);
  assert.equal(stale.values.has(RECOVERY_RETURN_KEY), false);

  const future = storage({ [RECOVERY_RETURN_KEY]: String(now + 1) });
  assert.equal(consumeRecoveryReturn(future, now), false);
  const invalid = storage({ [RECOVERY_RETURN_KEY]: "not-a-timestamp" });
  assert.equal(consumeRecoveryReturn(invalid, now), false);
  assert.equal(consumeRecoveryReturn(null, now), false);
  assert.equal(consumeRecoveryReturn({
    getItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  }, now), false);
});

test("recovery return only applies after a ready login at the allowed root or clients location", () => {
  const allowed = {
    enabled: true, marker: true, ready: true, logoutFailed: false, enteredAtRoot: true,
    pathname: "/", search: "", hash: "",
  };
  assert.equal(shouldReturnToRecovery(allowed), true);
  assert.equal(shouldReturnToRecovery({ ...allowed, hash: CLIENTS_ROUTE }), true);

  for (const override of [
    { enabled: false }, { marker: false }, { ready: false }, { logoutFailed: true },
    { enteredAtRoot: false }, { pathname: "/manage" }, { search: "?x=1" },
    { hash: "#/manage/organization" },
  ]) {
    assert.equal(shouldReturnToRecovery({ ...allowed, ...override }), false, JSON.stringify(override));
  }
  assert.equal(RECOVERY_PATH, "/organization/recovery");
});

function bundle(env: NodeJS.ProcessEnv): string {
  const output = mkdtempSync(join(tmpdir(), "rete-ui162-recovery-"));
  try {
    execFileSync(process.execPath, [build, output], { env, stdio: "pipe" });
    return readdirSync(output, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".js"))
      .map(file => readFileSync(join(output, file), "utf8")).join("\n");
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

test("recovery entry is present only in builds that enable recovery", () => {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.RETE_MANAGEMENT_SOFTWARE_PROFILE;
  delete base.RETE_MANAGEMENT_ORGANIZATION_WORKSPACE;
  delete base.RETE_MANAGEMENT_RECOVERY;

  const off = bundle(base);
  assert.ok(off.includes("/auth/login"));
  assert.equal(off.includes("조직 계정 복구"), false);
  assert.equal(off.includes("organization-recovery"), false);

  const on = bundle({ ...base, RETE_MANAGEMENT_RECOVERY: "1" });
  assert.ok(on.includes("조직 계정 복구"));
  assert.ok(on.includes("organization-recovery"));
  assert.ok(on.includes(RECOVERY_PATH));
  assert.ok(on.includes("/auth/login"));
});
