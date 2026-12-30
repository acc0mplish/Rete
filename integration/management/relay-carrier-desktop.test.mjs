import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureDesktop } from './tests/relay-carrier-desktop.mjs';
import { frameSizes, syntheticFrame } from './tests/relay-carrier-fixture.mjs';
import { respondToFixtureFrame } from './tests/relay-carrier-peer.mjs';

const expected = [
  { pixels: [0, 0, 0, 154], selection: 3 },
  { pixels: [167, 0, 0, 0], selection: 0 },
  { pixels: [0, 180, 0, 0], selection: 1 },
  { pixels: [0, 0, 193, 0], selection: 2 },
];

for (const size of frameSizes) {
  for (const generation of [1, 2, 3, 4]) {
    test(`desktop receives exact generation ${generation} at ${size} bytes`, async () => {
      const desktop = createFixtureDesktop(generation, size);
      const respond = (frame) => respondToFixtureFrame(frame, generation, size, undefined, desktop);
      const screen = syntheticFrame('screen', generation, size);
      const input = syntheticFrame('input', generation, size);
      const empty = { pixels: [0, 0, 0, 0], selection: null, paints: 0, selections: 0 };
      assert.equal(desktop.receiveInput(input), false);

      if (generation > 1) {
        const previous = syntheticFrame('screen', generation - 1, size);
        assert.deepEqual(await respond(previous), { status: 'stale' });
        assert.equal(desktop.receiveScreen(previous), false);
      }
      if (generation > 2) {
        assert.deepEqual(await respond(syntheticFrame('screen', 1, size)), { status: 'invalid' });
      }
      const changedScreen = Buffer.from(screen);
      changedScreen[size - 1] ^= 1;
      assert.deepEqual(await respond(changedScreen), { status: 'invalid' });
      assert.deepEqual(desktop.snapshot(), empty);

      const response = await respond(screen);
      assert.deepEqual(response, { status: 'accepted', frame: input });
      const { pixels, selection } = expected[generation - 1];
      const painted = { pixels, selection: null, paints: 1, selections: 0 };
      assert.deepEqual(desktop.snapshot(), painted);
      if (generation > 1) {
        assert.equal(desktop.receiveInput(syntheticFrame('input', generation - 1, size)), false);
      }
      const changedInput = Buffer.from(input);
      changedInput[size - 1] ^= 1;
      assert.equal(desktop.receiveInput(changedInput), false);
      assert.equal(desktop.receiveInput(screen), false);
      assert.deepEqual(desktop.snapshot(), painted);

      assert.equal(desktop.receiveInput(response.frame), true);
      assert.equal(desktop.receiveInput(input), false);
      assert.deepEqual(await respond(screen), { status: 'invalid' });
      assert.deepEqual(desktop.snapshot(), { ...painted, selection, selections: 1 });
    });
  }
}
