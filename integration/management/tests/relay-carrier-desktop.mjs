import { syntheticFrame } from './relay-carrier-fixture.mjs';

export function createFixtureDesktop(generation, size) {
  const screen = syntheticFrame('screen', generation, size);
  const input = syntheticFrame('input', generation, size);
  const pixels = [0, 0, 0, 0];
  let selection = null;
  let paints = 0;
  let selections = 0;

  return {
    receiveScreen(frame) {
      if (paints !== 0 || !screen.equals(frame)) return false;
      const marker = frame[4];
      pixels[(marker + 17) % pixels.length] = marker;
      paints += 1;
      return true;
    },
    receiveInput(frame) {
      if (paints !== 1 || selections !== 0 || !input.equals(frame)) return false;
      const target = frame[4] % pixels.length;
      if (pixels[target] === 0) return false;
      selection = target;
      selections += 1;
      return true;
    },
    snapshot() {
      return { pixels: [...pixels], selection, paints, selections };
    },
  };
}
