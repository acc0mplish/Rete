import { fstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { encodeTerminalFrame, validTerminalSize } from "../src/lib/terminal-graphics.ts";
import { createTerminalViewport, sampleTerminalViewport } from "../src/lib/terminal-viewport.ts";
import { terminalPreviewEvidence, terminalPreviewScene } from "./terminal-preview.mjs";

const HEADER_BYTES = 14;
const MAX_RECORDS = 8;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_STREAM_BYTES = 2 * MAX_PAYLOAD_BYTES + MAX_RECORDS * HEADER_BYTES;
const WINDOW = 1;
const FRAME = 2;
const END = 3;
const ABORT = 4;

function syntheticGraphics(protocol, display) {
  const scene = terminalPreviewScene();
  const view = createTerminalViewport(scene, display);
  return Buffer.from(encodeTerminalFrame(protocol, sampleTerminalViewport(scene, view)), "ascii");
}

// Wire header: kind, protocol, window generation (u32), width and height
// (u16 each), payload length (u32). All integers are big-endian.
function record(kind, protocol, generation = 0, size = { width: 0, height: 0 }, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeUInt8(protocol === "kitty" ? 1 : 2, 1);
  header.writeUInt32BE(generation, 2);
  header.writeUInt16BE(size.width, 6);
  header.writeUInt16BE(size.height, 8);
  header.writeUInt32BE(payload.length, 10);
  return Buffer.concat([header, payload]);
}

export function terminalFrameSample(protocol) {
  const first = { width: 48, height: 24 };
  const resized = { width: 32, height: 18 };
  return Buffer.concat([
    record(WINDOW, protocol, 1, first),
    record(FRAME, protocol, 1, first, syntheticGraphics(protocol, first)),
    record(WINDOW, protocol, 2, resized),
    record(FRAME, protocol, 1, first, syntheticGraphics(protocol, first)),
    record(FRAME, protocol, 2, resized, syntheticGraphics(protocol, resized)),
    record(END, protocol),
  ]);
}

const rejected = (reason) => ({ ok: false, reason });

export function inspectTerminalFrames(bytes, protocol) {
  const protocolId = protocol === "kitty" ? 1 : 2;
  const windows = new Map();
  let generation = 0;
  let latest = null;
  let stale = 0;
  let offset = 0;
  let records = 0;

  if (bytes.length > MAX_STREAM_BYTES) return rejected("stream-limit");
  while (offset < bytes.length) {
    if (++records > MAX_RECORDS) return rejected("record-limit");
    if (bytes.length - offset < HEADER_BYTES) return rejected("partial-header");
    const kind = bytes[offset];
    if (bytes[offset + 1] !== protocolId) return rejected("protocol-mismatch");
    const id = bytes.readUInt32BE(offset + 2);
    const size = { width: bytes.readUInt16BE(offset + 6), height: bytes.readUInt16BE(offset + 8) };
    const length = bytes.readUInt32BE(offset + 10);
    offset += HEADER_BYTES;

    if (length > MAX_PAYLOAD_BYTES) return rejected("encoding-limit");
    if (kind === END || kind === ABORT) {
      if (id || size.width || size.height || length || offset !== bytes.length) return rejected("invalid-control");
      if (kind === ABORT) return rejected("interrupted");
      if (!latest) return rejected("missing-current-frame");
      return { ok: true, protocol, generation, ...latest, stale };
    }
    if (kind !== WINDOW && kind !== FRAME) return rejected("unknown-record");
    if (!validTerminalSize(size)) return rejected("invalid-size");
    if (kind === WINDOW) {
      if (length || id !== generation + 1) return rejected("invalid-window");
      generation = id;
      windows.set(id, size);
      latest = null;
      continue;
    }

    const window = windows.get(id);
    if (!window || window.width !== size.width || window.height !== size.height) {
      return rejected("frame-window-mismatch");
    }
    if (length > bytes.length - offset) return rejected("partial-frame");
    const payload = bytes.subarray(offset, offset + length);
    offset += length;
    if (!payload.equals(syntheticGraphics(protocol, window))) return rejected("invalid-encoding");
    if (id < generation) {
      stale++;
      continue;
    }
    if (latest) return rejected("duplicate-frame");
    latest = size;
  }
  return rejected("interrupted");
}

async function receive(protocol) {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > MAX_STREAM_BYTES) return rejected("stream-limit");
    chunks.push(chunk);
  }
  return inspectTerminalFrames(Buffer.concat(chunks, length), protocol);
}

function isPipe(fd) {
  const stat = fstatSync(fd);
  return stat.isFIFO() || stat.isSocket();
}

function writeOutput(bytes) {
  return new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => error ? reject(error) : resolve());
  });
}

async function main([mode, confirm, ...extra]) {
  if (extra.length || !["--send", "--receive"].includes(mode)
    || !["--confirm-kitty", "--confirm-sixel"].includes(confirm)) {
    process.stderr.write("Usage: node client/scripts/terminal-frames.mjs (--send | --receive) (--confirm-kitty | --confirm-sixel)\n");
    return 2;
  }

  const { route, kittyConfirmed, sixelConfirmed } = terminalPreviewEvidence(
    process.env, confirm === "--confirm-kitty", confirm === "--confirm-sixel",
  );
  if (route === "multiplexed" || (!kittyConfirmed && !sixelConfirmed)) {
    process.stderr.write(route === "multiplexed" ? "multiplexed\n" : "unsupported\n");
    return 1;
  }
  if (!isPipe(1) || (mode === "--receive" && !isPipe(0))) {
    process.stderr.write("pipe-required\n");
    return 1;
  }

  const protocol = kittyConfirmed ? "kitty" : "sixel";
  if (mode === "--send") {
    await writeOutput(terminalFrameSample(protocol));
    return 0;
  }
  const result = await receive(protocol);
  if (!result.ok) {
    process.stderr.write(`${result.reason}\n`);
    return 1;
  }
  await writeOutput(`${JSON.stringify(result)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.on("error", () => { process.exitCode = 1; });
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch {
    process.stderr.write("pipe-io-error\n");
    process.exitCode = 1;
  }
}
