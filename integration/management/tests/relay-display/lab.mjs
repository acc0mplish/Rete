import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createFixtureCertificate } from '../relay-carrier-certificate.mjs';
import { ioTimeoutMs, loopback } from '../relay-carrier-fixture.mjs';
import { observeRestrictedUdp, restrictedPort } from '../relay-restricted-route.mjs';
import { cycleTimeoutMs, elapsed, measureDisplay, serveDisplay } from './peer.mjs';

export async function runRestrictedDisplayLab() {
  const udp = await observeRestrictedUdp();
  const credentials = await createFixtureCertificate();
  let cycle;
  let server;
  const sockets = new Set();
  const cycles = [];

  try {
    server = createServer({
      ...credentials, minVersion: 'TLSv1.2', handshakeTimeout: ioTimeoutMs,
    }, (socket) => {
      if (!cycle || cycle.peer || socket.remoteAddress !== loopback) {
        socket.destroy();
        return;
      }
      const active = cycle;
      active.peer = serveDisplay(socket, active.generation).catch((error) => {
        active.error = error;
        socket.destroy();
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      const deadline = setTimeout(() => socket.destroy(), cycleTimeoutMs);
      socket.once('close', () => {
        clearTimeout(deadline);
        sockets.delete(socket);
      });
    });

    const listening = once(server, 'listening', { signal: AbortSignal.timeout(ioTimeoutMs) });
    server.listen({ host: loopback, port: restrictedPort });
    await listening;
    for (const generation of [1, 2, 3, 4]) {
      const started = performance.now();
      cycle = { generation };
      const result = await measureDisplay(credentials.cert, generation);
      assert.ok(cycle.peer, 'Display fixture peer missing');
      await cycle.peer;
      if (cycle.error) throw cycle.error;
      cycles.push({ ...result, cycleMs: elapsed(started) });
      cycle = undefined;
    }
    return { measurement: 'linux-gtk-tls-443', udp, cycles };
  } finally {
    credentials.key.fill(0);
    for (const socket of sockets) socket.destroy();
    try {
      if (server) {
        await new Promise((resolveClose, reject) => {
          const deadline = setTimeout(
            () => reject(new Error('Display fixture server close timed out')), ioTimeoutMs,
          );
          server.close(() => {
            clearTimeout(deadline);
            resolveClose();
          });
        });
      }
    } finally {
      await cycle?.peer;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--restricted-display') {
    console.error('Pass --restricted-display in the offline Linux fixture');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await runRestrictedDisplayLab(), null, 2));
    } catch (error) {
      console.error(`Restricted display fixture failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
