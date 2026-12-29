# PRD-416 isolated VT benchmark

Run from the repository root on macOS after the coordinator places the verified
PRD-416 libghostty-vt 1.1.0 dylib at
`client/node_modules/.rete-vt-lab/lib/libghostty-vt.dylib`. Use the headers already
in that lab's `include/` and the installed client dependency @xterm/xterm 6.0.0.
Use Node 22.18 or newer. The commands work offline.

Run each command only after the previous one succeeds.

```sh
lab="$PWD/client/node_modules/.rete-vt-lab"
scratch="$(mktemp -d /tmp/rete-vt-spike.XXXXXXXX)"
cc -std=c11 -O2 -Wall -Wextra -I"$lab/include" \
  client/scripts/vt-spike/ghostty.c "$lab/lib/libghostty-vt.dylib" \
  -Wl,-rpath,"$lab/lib" -o "$scratch/ghostty"
node client/scripts/vt-spike/corpus.mjs > "$scratch/corpus.vt"
node --test client/tests/vt-spike.test.ts
"$scratch/ghostty" < "$scratch/corpus.vt"
node client/scripts/vt-spike/xterm.mjs < "$scratch/corpus.vt"
```

Both runners read the same generated file from stdin and report one JSON object
on stdout. Compare `bytes` and `rounds` before comparing `median_ms`. Expect
10,816 input bytes per round. Record the library build provenance from PRD-416
alongside the reported version, Node version, architecture, and OS.

Each engine starts with a fresh 80×24 terminal per round and receives the same
two byte slices. One warmup precedes seven measured rounds. The monotonic clock
covers the two synchronous writes, including UTF-8 decoding, VT parsing, and
grid updates. Setup, input I/O, validation, resize, and teardown are outside the
timed intervals. Both validate the alternate screen text and SGR color, then
the restored primary screen and scrollback text, and the preserved line after
a resize to 100×24.

The Node runner instantiates the installed browser distribution without opening
a DOM terminal. Its pinned internal `writeSync` path avoids event-loop timing
and is used with the built-in synchronous handlers. Rendering, keyboard and IME
behavior, and packaged application size require separate evidence.

Record raw and gzip bytes for the exact artifacts used above. The JS file is
the full xterm entry bundle, which also contains browser-facing code.

```sh
xterm="$PWD/client/node_modules/@xterm/xterm/lib/xterm.js"
wc -c "$lab/lib/libghostty-vt.dylib" "$xterm"
gzip -n -c "$lab/lib/libghostty-vt.dylib" | wc -c
gzip -n -c "$xterm" | wc -c
```
