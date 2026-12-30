export const loopback = '127.0.0.1';
export const responseLagMs = 10;
export const frameSizes = Object.freeze([16 * 1024, 256 * 1024]);

const headerBytes = 4;
const generations = [1, 2, 3, 4];
const directions = ['screen', 'input'];

export function syntheticFrame(direction, generation, size) {
  if (!directions.includes(direction) || !generations.includes(generation) || !frameSizes.includes(size)) {
    throw new RangeError('Unknown carrier lab sample');
  }
  const frame = Buffer.alloc(size);
  frame[0] = generation;
  frame[1] = directions.indexOf(direction) + 1;
  frame.writeUInt16BE(size / 1024, 2);
  for (let index = headerBytes; index < size; index += 1) {
    frame[index] = (index * 31 + frame[1] * 17 + generation * 13) & 255;
  }
  return frame;
}

export const ioTimeoutMs = 5_000;
export const wireStatus = Object.freeze({
  accepted: 0, version: 1, policy: 2, stale: 3, invalid: 4,
});

export function fixtureReader(socket) {
  const chunks = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  return async function readExact(size, allowEnd = false) {
    const result = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      if (pending.length === 0) {
        const next = await chunks.next();
        if (next.done) {
          if (allowEnd && offset === 0) return null;
          throw new Error('Truncated carrier fixture message');
        }
        pending = next.value;
      }
      const count = Math.min(size - offset, pending.length);
      pending.copy(result, offset, 0, count);
      pending = pending.subarray(count);
      offset += count;
    }
    return result;
  };
}
