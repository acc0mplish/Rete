import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { frameSizes, ioTimeoutMs, syntheticFrame } from '../relay-carrier-fixture.mjs';
import { observeRestrictedUdp } from '../relay-restricted-route.mjs';

const executable = fileURLToPath(new URL('./display-gtk', import.meta.url));

function checkFixture({ role, generation, size, body, env, expected = '', guard = false }) {
  const result = spawnSync(executable, [role, String(generation), String(size)], {
    env, input: body, shell: false, timeout: ioTimeoutMs, killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
  });
  // The environment guards can exit before consuming the valid input.
  if (result.error && !(guard && result.error.code === 'EPIPE')) throw result.error;
  assert.equal(result.signal, null, 'Fixture terminated by a signal');
  assert.equal(result.status, expected ? 0 : 1, result.stderr?.toString());
  assert.deepEqual(result.stdout, Buffer.from(expected, 'ascii'));
}

test('native GTK fixture acceptance', {
  skip: process.env.RETE_GTK_FIXTURE !== '1' && 'Requires RETE_GTK_FIXTURE=1 in the isolated Linux guest',
}, async (t) => {
  assert.equal(process.env.DISPLAY, ':97', 'Fixture requires DISPLAY=:97');
  // The existing probe calls requireRestrictedGuest before opening the UDP socket.
  const udp = await observeRestrictedUdp();
  assert.equal(udp.observation, 'udp-loopback-policy-denied');
  assert.ok(['bind', 'send'].includes(udp.stage));
  assert.ok(['EACCES', 'EPERM'].includes(udp.code));

  const env = { RETE_GTK_FIXTURE: '1', DISPLAY: ':97', LC_ALL: 'C' };
  if (process.env.XAUTHORITY) env.XAUTHORITY = process.env.XAUTHORITY;

  for (const role of ['screen', 'input']) {
    for (const size of frameSizes) {
      for (const generation of [1, 2, 3, 4]) {
        await t.test(`${role} ${size} generation ${generation}`, () => {
          const body = syntheticFrame(role, generation, size);
          const request = { role, generation, size, body, env };
          const target = (body[4] + (role === 'screen' ? 17 : 0)) % 4;
          checkFixture({ ...request, expected: `OK ${role} ${generation} ${size} ${target}\n` });
        });
      }

      const generation = 2;
      const body = syntheticFrame(role, generation, size);
      const request = { role, generation, size, body, env };
      const otherRole = role === 'screen' ? 'input' : 'screen';
      const invalidBodies = [
        ['wrong generation', syntheticFrame(role, 1, size)],
        ['wrong direction', syntheticFrame(otherRole, generation, size)],
        ['truncated body', body.subarray(0, -1)],
        ['trailing byte', Buffer.concat([body, Buffer.of(0)])],
      ];
      for (const [label, index] of [
        ['size header high byte', 2],
        ['fourth header byte', 3],
        ['first payload byte', 4],
        ['fourth payload byte', 7],
        ['last payload byte', size - 1],
      ]) {
        const changed = Buffer.from(body);
        changed[index] ^= 1;
        invalidBodies.push([label, changed]);
      }
      for (const [label, invalidBody] of invalidBodies) {
        await t.test(`${role} ${size} rejects ${label}`, () => {
          checkFixture({ ...request, body: invalidBody });
        });
      }
    }
  }

  const size = frameSizes[0];
  const request = { role: 'screen', generation: 2, size, body: syntheticFrame('screen', 2, size) };
  for (const variable of ['DISPLAY', 'RETE_GTK_FIXTURE']) {
    await t.test(`rejects missing ${variable}`, () => {
      const guardEnv = { ...env };
      delete guardEnv[variable];
      checkFixture({ ...request, env: guardEnv, guard: true });
    });
  }
});
