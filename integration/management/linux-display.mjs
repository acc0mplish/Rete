import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isCanonicalAbsolutePath } from './private-snapshot.mjs';

export function currentDisplayKey(session) {
  const uid = BigInt(process.getuid());
  let path;
  if (session === 'x11') {
    const display = /^:([0-9]+)(?:\.[0-9]+)?$/.exec(process.env.DISPLAY);
    if (!display) return;
    path = `/tmp/.X11-unix/X${display[1]}`;
  } else {
    const { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: display } = process.env;
    if (!isCanonicalAbsolutePath(runtime) || !/^wayland-[0-9]+$/.test(display)) return;
    const directory = lstatSync(runtime, { bigint: true });
    if (!directory.isDirectory() || directory.uid !== uid ||
        (directory.mode & 0o7777n) !== 0o700n) return;
    path = join(runtime, display);
  }
  if (realpathSync(path) !== path) return;
  const socket = lstatSync(path, { bigint: true });
  if (!socket.isSocket() || (socket.uid !== uid && !(session === 'x11' && socket.uid === 0n))) return;
  return `${socket.dev}:${socket.ino}:${socket.ctimeNs}`;
}
