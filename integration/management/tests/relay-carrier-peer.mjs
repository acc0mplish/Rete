import { setTimeout as delay } from 'node:timers/promises';
import { createFixtureDesktop } from './relay-carrier-desktop.mjs';
import { fixtureReader, frameSizes, ioTimeoutMs, responseLagMs, syntheticFrame, wireStatus } from './relay-carrier-fixture.mjs';

export function admitFixtureConnection(version, policy) {
  if (version !== 1) return 'version';
  if (policy !== 'synthetic-only') return 'policy';
  return 'accepted';
}

export async function respondToFixtureFrame(
  frame, generation, size, signal, desktop = createFixtureDesktop(generation, size),
) {
  if (generation > 1 && frame.equals(syntheticFrame('screen', generation - 1, size))) {
    return { status: 'stale' };
  }
  if (!desktop.receiveScreen(frame)) return { status: 'invalid' };

  await delay(responseLagMs, undefined, { signal });
  return { status: 'accepted', frame: syntheticFrame('input', generation, size) };
}

export async function serveFixturePeer(socket, { generation, counts, desktops }) {
  const read = fixtureReader(socket);
  const abort = new AbortController();
  socket.once('close', () => abort.abort());
  socket.setTimeout(ioTimeoutMs, () => socket.destroy(new Error('Carrier peer timed out')));

  const hello = await read(2);
  const admission = admitFixtureConnection(hello[0], hello[1] === 1 ? 'synthetic-only' : 'denied');
  socket.write(Buffer.from([wireStatus[admission]]));
  if (admission !== 'accepted') {
    socket.end();
    return;
  }

  while (true) {
    const command = await read(1, true);
    if (!command) return;
    if (command[0] === 255) {
      socket.end();
      return;
    }
    const size = frameSizes[command[0]];
    if (!size) {
      socket.end(Buffer.from([wireStatus.invalid]));
      return;
    }
    const response = await respondToFixtureFrame(
      await read(size), generation, size, abort.signal, desktops[command[0]],
    );
    counts[response.status] += 1;
    socket.write(Buffer.from([wireStatus[response.status]]));
    if (response.frame) socket.write(response.frame);
  }
}
