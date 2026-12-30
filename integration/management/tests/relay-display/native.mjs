import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ioTimeoutMs, syntheticFrame } from '../relay-carrier-fixture.mjs';

const executable = fileURLToPath(new URL('./display-gtk', import.meta.url));

export async function runDisplay(role, generation, size, body, signal) {
  assert.ok(Buffer.isBuffer(body) && body.equals(syntheticFrame(role, generation, size)),
    'Invalid display fixture body');
  signal.throwIfAborted();
  const target = role === 'screen' ? (body[4] + 17) % 4 : body[4] % 4;
  const expected = Buffer.from(`OK ${role} ${generation} ${size} ${target}\n`, 'ascii');
  await new Promise((resolve, reject) => {
    let failure;
    let offset = 0;
    const child = spawn(executable, [role, String(generation), String(size)], {
      stdio: ['pipe', 'pipe', 'ignore'], timeout: ioTimeoutMs, killSignal: 'SIGKILL', signal,
    });
    function fail(error) {
      failure ??= error;
      child.kill('SIGKILL');
    }
    child.on('error', (error) => { failure ??= error; });
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.on('data', (chunk) => {
      const end = offset + chunk.length;
      if (!chunk.equals(expected.subarray(offset, end))) {
        fail(new Error('Unexpected display fixture output'));
        return;
      }
      offset = end;
    });
    child.once('close', (code, termination) => {
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Display fixture exited with ${termination ?? code}`));
      else if (offset !== expected.length) reject(new Error('Incomplete display fixture output'));
      else resolve();
    });
    child.stdin.end(body);
  });
  return target;
}
