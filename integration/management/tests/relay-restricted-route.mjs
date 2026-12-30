import { createSocket } from 'node:dgram';
import { frameSizes, ioTimeoutMs, loopback, syntheticFrame } from './relay-carrier-fixture.mjs';
import { requireRestrictedGuest } from './relay-restricted-guest.mjs';

export const restrictedPort = 443;

export async function observeRestrictedUdp() {
  await requireRestrictedGuest();
  const payload = syntheticFrame('screen', 1, frameSizes[0]);
  const socket = createSocket('udp4');
  try {
    return await new Promise((resolve, reject) => {
      let stage = 'bind';
      let settled = false;
      const deadline = setTimeout(() => finish(new Error('UDP probe produced no policy result')), ioTimeoutMs);
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (error?.code === 'EACCES' || error?.code === 'EPERM') {
          resolve({ observation: 'udp-loopback-policy-denied', stage, code: error.code });
        } else {
          reject(error ?? new Error('UDP send succeeded without the required policy denial'));
        }
      }

      socket.on('error', finish);
      try {
        socket.bind(0, loopback, () => {
          if (settled) return;
          stage = 'send';
          try {
            socket.send(payload, restrictedPort, loopback, finish);
          } catch (error) {
            finish(error);
          }
        });
      } catch (error) {
        finish(error);
      }
    });
  } finally {
    socket.close();
  }
}
