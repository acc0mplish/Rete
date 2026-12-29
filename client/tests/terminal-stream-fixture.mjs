import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/terminal-frames.mjs", import.meta.url));

export function launchTerminalFixture(args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 5000,
    killSignal: "SIGKILL",
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  // The receiver can close its input before the producer finishes.
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") child.kill();
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => {
      resolve({ status, signal, stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
  return { child, closed };
}

export async function collectTerminalFixture({ child, closed }) {
  const stdout = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  return { ...await closed, stdout: Buffer.concat(stdout) };
}

// Mutations work on copies. Frame bytes remain confined to local pipes.
export function splitTerminalSample(bytes) {
  const records = [];
  for (let offset = 0; offset < bytes.length;) {
    const end = offset + 14 + bytes.readUInt32BE(offset + 10);
    records.push(Buffer.from(bytes.subarray(offset, end)));
    offset = end;
  }
  return records;
}
