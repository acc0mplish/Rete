import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/check_terminal_ssh.py", import.meta.url));
const pythonPath = process.env.RETE_TERMINAL_SSH_PYTHONPATH;

for (const protocol of ["kitty", "sixel"]) {
  for (const scenario of ["approved", "revoked", "stale", "abort"]) {
    test(`local SSH terminal ${protocol} / ${scenario}`, {
      skip: pythonPath ? false : "requires coordinator-provided Paramiko 5.1.0 on RETE_TERMINAL_SSH_PYTHONPATH",
    }, () => {
      const result = spawnSync(
        "python3",
        ["-B", "-S", "-s", "-P", fixture, process.execPath, protocol, scenario],
        {
          env: { PATH: process.env.PATH, PYTHONPATH: pythonPath },
          encoding: "utf8",
          shell: false,
          timeout: 25_000,
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024,
        },
      );
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { protocol, scenario });
    });
  }
}
