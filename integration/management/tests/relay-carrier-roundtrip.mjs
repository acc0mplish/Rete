import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { checkServerIdentity, connect } from 'node:tls';
import {
  fixtureReader, frameSizes, ioTimeoutMs, loopback, syntheticFrame, wireStatus,
} from './relay-carrier-fixture.mjs';

const expectedDesktops = [
  { pixels: [0, 0, 0, 154], selection: 3 },
  { pixels: [167, 0, 0, 0], selection: 0 },
  { pixels: [0, 180, 0, 0], selection: 1 },
  { pixels: [0, 0, 193, 0], selection: 2 },
];

export async function measureFixtureRoundTrips(port, cert, { generation, desktops }) {
  const pin = new X509Certificate(cert).raw;
  const results = { generation, samples: [], refusals: [] };

  async function useConnection({ servername = 'localhost', trusted = true }, exercise) {
    const started = performance.now();
    const socket = connect({
      host: loopback,
      port,
      servername,
      ca: trusted ? [cert] : [],
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity(host, peer) {
        const hostnameError = checkServerIdentity(host, peer);
        if (hostnameError) return hostnameError;
        if (!pin.equals(peer.raw)) return new Error('Unexpected carrier fixture certificate');
        return undefined;
      },
    });
    socket.on('error', () => {});
    socket.setTimeout(ioTimeoutMs, () => socket.destroy(new Error('Carrier client timed out')));
    try {
      await once(socket, 'secureConnect');
      assert.equal(socket.authorized, true);
      return await exercise(socket, fixtureReader(socket), performance.now() - started);
    } finally {
      socket.destroy();
    }
  }

  if (generation === 1) {
    async function expectTlsRefusal(options, code, status) {
      await assert.rejects(useConnection(options, () => {
        assert.fail('TLS refusal unexpectedly reached application protocol');
      }), { code });
      results.refusals.push(status);
    }

    await expectTlsRefusal({ trusted: false }, 'DEPTH_ZERO_SELF_SIGNED_CERT', 'trust');
    await expectTlsRefusal({ servername: 'wrong.invalid' }, 'ERR_TLS_CERT_ALTNAME_INVALID', 'hostname');
    for (const [hello, status] of [[[2, 1], 'version'], [[1, 0], 'policy']]) {
      await useConnection({}, async (socket, read) => {
        socket.write(Buffer.from(hello));
        assert.equal((await read(1))[0], wireStatus[status]);
        assert.equal(await read(1, true), null);
      });
      results.refusals.push(status);
    }
  }

  await useConnection({}, async (socket, read, tlsConnectMs) => {
    const admissionStarted = performance.now();
    socket.write(Buffer.from([1, 1]));
    assert.equal((await read(1))[0], wireStatus.accepted);
    results.tlsConnectMs = tlsConnectMs;
    results.admissionMs = performance.now() - admissionStarted;

    async function request(index, frame) {
      const started = performance.now();
      socket.write(Buffer.from([index]));
      socket.write(frame);
      return { status: (await read(1))[0], started };
    }

    for (const [index, size] of frameSizes.entries()) {
      const desktop = desktops[index];
      let staleGeneration = null;
      if (generation > 1) {
        const before = desktop.snapshot();
        const previous = generation - 1;
        const { status } = await request(index, syntheticFrame('screen', previous, size));
        assert.equal(status, wireStatus.stale);
        assert.deepEqual(desktop.snapshot(), before);
        staleGeneration = previous;
        results.refusals.push('stale');
      }
      const { status, started } = await request(index, syntheticFrame('screen', generation, size));
      assert.equal(status, wireStatus.accepted);
      assert.equal(desktop.receiveInput(await read(size)), true);
      const roundTripMs = performance.now() - started;
      results.samples.push({ screenBytes: size, inputBytes: size, roundTripMs, staleGeneration });
    }
    if (generation === 1) {
      const { status } = await request(0, syntheticFrame('input', 1, frameSizes[0]));
      assert.equal(status, wireStatus.invalid);
      results.refusals.push('invalid');
    }
    socket.write(Buffer.from([255]));
    assert.equal(await read(1, true), null);
    for (const desktop of desktops) {
      assert.deepEqual(desktop.snapshot(), {
        ...expectedDesktops[generation - 1], paints: 1, selections: 1,
      });
    }
  });
  return results;
}
