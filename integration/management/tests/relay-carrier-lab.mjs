import { once } from 'node:events';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createFixtureCertificate } from './relay-carrier-certificate.mjs';
import { ioTimeoutMs, loopback } from './relay-carrier-fixture.mjs';
import { serveFixturePeer } from './relay-carrier-peer.mjs';
import { measureFixtureRoundTrips } from './relay-carrier-roundtrip.mjs';

export async function runCarrierLab() {
  const credentials = await createFixtureCertificate();
  let generation = 1;
  let counts;
  const sockets = new Set();
  const peers = [];
  const errors = [];
  const server = createServer({
    ...credentials, minVersion: 'TLSv1.2', handshakeTimeout: ioTimeoutMs,
  }, (socket) => {
    socket.on('error', () => {});
    peers.push(serveFixturePeer(socket, generation, counts).catch((error) => {
      errors.push(error);
      socket.destroy();
    }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  async function measure(port) {
    counts = { accepted: 0, stale: 0, invalid: 0 };
    const result = await measureFixtureRoundTrips(port, credentials.cert, generation);
    await Promise.all(peers.splice(0));
    if (errors.length > 0) throw errors[0];
    return { ...result, counts };
  }

  try {
    const listening = once(server, 'listening');
    server.listen({ host: loopback, port: 0 });
    await listening;
    const { port } = server.address();
    const initial = await measure(port);
    generation = 2;
    const reconnects = [];
    for (let index = 0; index < 3; index += 1) {
      const started = performance.now();
      const result = await measure(port);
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === '--run') {
    try {
      const report = await runCarrierLab();
      console.log(JSON.stringify(report, null, 2));
    } catch {
      console.error('Carrier TLS fixture failed');
      process.exitCode = 1;
    }
  } else {
    console.error('Pass --run to start the local carrier TLS fixture');
    process.exitCode = 2;
  }
}
