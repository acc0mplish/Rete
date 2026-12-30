import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { checkServerIdentity, connect } from 'node:tls';
import {
  fixtureReader, frameSizes, ioTimeoutMs, loopback, syntheticFrame, wireStatus,
} from '../relay-carrier-fixture.mjs';
import { admitFixtureConnection } from '../relay-carrier-peer.mjs';
import { restrictedPort } from '../relay-restricted-route.mjs';
import { runDisplay } from './native.mjs';

export const cycleTimeoutMs = 6 * ioTimeoutMs;

export function boundFixtureSocket(socket) {
  const abort = new AbortController();
  const destroy = () => socket.destroy(new Error('Display fixture socket timed out'));
  const deadline = setTimeout(destroy, cycleTimeoutMs);
  socket.on('error', () => {});
  socket.setTimeout(ioTimeoutMs, destroy);
  socket.once('close', () => {
    clearTimeout(deadline);
    abort.abort();
  });
  return abort.signal;
}

export async function serveDisplay(socket, generation) {
  const signal = boundFixtureSocket(socket);
  const read = fixtureReader(socket);
  const hello = await read(2);
  const admission = admitFixtureConnection(hello[0], hello[1] === 1 ? 'synthetic-only' : 'denied');
  socket.write(Buffer.from([wireStatus[admission]]));
  if (admission !== 'accepted') {
    socket.end();
    return;
  }

  async function receive(index, expectedGeneration) {
    assert.equal((await read(1))[0], index, 'Unexpected display sample order');
    const size = frameSizes[index];
    const body = await read(size);
    if (!body.equals(syntheticFrame('screen', expectedGeneration, size))) {
      socket.end(Buffer.from([wireStatus.invalid]));
      throw new Error('Unexpected display screen body');
    }
    return body;
  }

  if (generation > 1) {
    for (const index of frameSizes.keys()) {
      await receive(index, generation - 1);
      socket.write(Buffer.from([wireStatus.stale]));
    }
  }
  for (const [index, size] of frameSizes.entries()) {
    const body = await receive(index, generation);
    const target = await runDisplay('screen', generation, size, body, signal);
    socket.write(Buffer.from([wireStatus.accepted, target]));
    socket.write(syntheticFrame('input', generation, size));
  }
  assert.equal((await read(1))[0], 255, 'Unexpected display cycle terminator');
  socket.end();
}

export async function measureDisplay(cert, generation) {
  const pin = new X509Certificate(cert).raw;
  const started = performance.now();
  const socket = connect({
    host: loopback, port: restrictedPort, servername: 'localhost', ca: [cert],
    rejectUnauthorized: true, minVersion: 'TLSv1.2',
    checkServerIdentity(host, peer) {
      return checkServerIdentity(host, peer) ??
        (pin.equals(peer.raw) ? undefined : new Error('Unexpected display fixture certificate'));
    },
  });
  const signal = boundFixtureSocket(socket);
  try {
    await once(socket, 'secureConnect', { signal });
    assert.equal(socket.authorized, true);
    const read = fixtureReader(socket);
    socket.write(Buffer.from([1, 1]));
    assert.equal((await read(1))[0], wireStatus.accepted);
    const connectionMs = elapsed(started);
    const stale = [];
    const samples = [];

    function sendScreen(index, sampleGeneration) {
      socket.write(Buffer.from([index]));
      socket.write(syntheticFrame('screen', sampleGeneration, frameSizes[index]));
    }

    if (generation > 1) {
      for (const index of frameSizes.keys()) {
        sendScreen(index, generation - 1);
        assert.equal((await read(1))[0], wireStatus.stale);
        stale.push(generation - 1);
      }
    }
    for (const [index, size] of frameSizes.entries()) {
      const roundTripStarted = performance.now();
      sendScreen(index, generation);
      assert.equal((await read(1))[0], wireStatus.accepted);
      const screenTarget = (await read(1))[0];
      const input = await read(size);
      const inputTarget = await runDisplay('input', generation, size, input, signal);
      assert.equal(screenTarget, inputTarget, 'Display fixture targets differ');
      samples.push({
        screenBytes: size, inputBytes: input.length,
        roundTripMs: elapsed(roundTripStarted), screenTarget, inputTarget,
      });
    }
    socket.write(Buffer.from([255]));
    assert.equal(await read(1, true), null);
    return { generation, connectionMs, stale, samples };
  } finally {
    socket.destroy();
  }
}

export function elapsed(started) {
  const ms = performance.now() - started;
  assert.ok(Number.isFinite(ms) && ms > 0, 'Invalid display fixture timing');
  return ms;
}
