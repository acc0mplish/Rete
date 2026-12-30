import { once } from 'node:events';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createFixtureCertificate } from './relay-carrier-certificate.mjs';
import { createFixtureDesktop } from './relay-carrier-desktop.mjs';
import { frameSizes, ioTimeoutMs, loopback } from './relay-carrier-fixture.mjs';
import { serveFixturePeer } from './relay-carrier-peer.mjs';
import { measureFixtureRoundTrips } from './relay-carrier-roundtrip.mjs';
import { restrictedPort, observeRestrictedUdp } from './relay-restricted-route.mjs';
import { summarizeRestrictedCarrier } from './relay-carrier-comparison.mjs';

async function measureCarrierLab(listenPort) {
  const credentials = await createFixtureCertificate();
  let cycle;
  const sockets = new Set();
  const peers = [];
  const errors = [];
  const server = createServer({
    ...credentials, minVersion: 'TLSv1.2', handshakeTimeout: ioTimeoutMs,
  }, (socket) => {
    socket.on('error', () => {});
    peers.push(serveFixturePeer(socket, cycle).catch((error) => {
      errors.push(error);
      socket.destroy();
    }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  async function measure(port, generation) {
    const counts = { accepted: 0, stale: 0, invalid: 0 };
    const desktops = frameSizes.map((size) => createFixtureDesktop(generation, size));
    cycle = { generation, counts, desktops };
    const result = await measureFixtureRoundTrips(port, credentials.cert, cycle);
    await Promise.all(peers.splice(0));
    if (errors.length > 0) throw errors[0];
    return { ...result, counts };
  }

  try {
    const listening = once(server, 'listening');
    server.listen({ host: loopback, port: listenPort });
    await listening;
    const { port } = server.address();
    const initial = await measure(port, 1);
    const reconnects = [];
    for (const generation of [2, 3, 4]) {
      const started = performance.now();
      const result = await measure(port, generation);
      reconnects.push({ ...result, cycleMs: performance.now() - started });
    }
    return { initial, reconnects };
  } finally {
    const closed = new Promise((resolveClose) => server.close(resolveClose));
    for (const socket of sockets) socket.destroy();
    await closed;
    await Promise.all(peers);
    credentials.key.fill(0);
  }
}

export function runCarrierLab() {
  return measureCarrierLab(0);
}

export async function runRestrictedCarrierLab() {
  const udp = await observeRestrictedUdp();
  const report = {
    measurement: 'linux-offline-loopback-tls-443',
    udp,
    ...await measureCarrierLab(restrictedPort),
  };
  summarizeRestrictedCarrier(report);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (process.argv.length === 3 && ['--run', '--restricted-test'].includes(mode)) {
    try {
      const report = await (mode === '--run' ? runCarrierLab() : runRestrictedCarrierLab());
      console.log(JSON.stringify(report, null, 2));
    } catch (error) {
      console.error(mode === '--run' ? 'Carrier TLS fixture failed' : `Restricted carrier fixture failed: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    console.error('Pass --run for the local fixture or --restricted-test in the offline Linux fixture');
    process.exitCode = 2;
  }
}
