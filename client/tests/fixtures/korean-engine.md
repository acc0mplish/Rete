# PRD-650 fixed Korean input experiment

Run from the repository root. The Linux image needs Python 3 and the installed
`libhangul.so.1` runtime. The engine uses the 2-set keyboard and compares its
preedit and committed UCS-4 strings against independent literals at every step.
Coverage includes a simple final, `닭` with a compound final, backspace and
re-entry, splitting into committed `달` and preedit `가`, a fixture-managed
English switch and return, and cancellation with no text committed.

On Linux, run the regression checks and capture the engine trace:

```sh
python3 client/tests/fixtures/korean-engine.test.py
python3 client/tests/fixtures/korean-engine.py --synthetic engine > korean-engine-linux.json
```

Provide that capture as a local read-only input on macOS. Use existing Google
Chrome, Python Playwright with WebSocket routing, Node, and the client
dependencies and local Vite assets required by the cross-OS fixture.

```sh
python3 client/tests/browser/check_korean_engine.py --synthetic \
  < korean-engine-linux.json > korean-engine-chrome.json
```

Chrome loads the actual RemoteInput fixture over loopback Vite, blocks external
requests and sockets, and checks the entire outgoing batch at every operation.
CDP confirms the replacement `달` while `닭` is composing, then starts the
new preedit `가`. The capture checks trusted composition updates, composition
ends and exact forwarded commits, including no forwarding on cancellation
or simulated language toggles.

Optionally provide the Chrome trace to a fresh isolated Linux display. This
mode needs Tk, Xvfb and xauth already installed.

```sh
xvfb-run -a -s '-screen 0 640x480x24 -nolisten tcp' \
  python3 client/tests/fixtures/korean-engine.py --synthetic editor < korean-engine-chrome.json
```

The fresh Tk editor checks each prefix and the exact final string
`각달가밤A한` from six commits. Trace readers enforce the exact schema, order,
actions, stage and strings before launching Chrome or Tk. Trace files are
synthetic interchange data. Stage labels identify the intended pipeline step.

This experiment covers libhangul, simulated Chrome composition and candidate
replacement, RemoteInput forwarding at its event callback, and Tk insertion.
Native macOS IME and candidate UI, physical keyboard input, Rete transport,
and the target application require separate verification.
