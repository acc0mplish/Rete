# PRD-624 Korean cross-OS synthetic replay

Run from the repository root. The Chrome capture needs installed Google Chrome,
Playwright with WebSocket routing support, and preinstalled client dependencies
and local assets required by the existing Korean cross-surface check. Vite serves
those assets on loopback. Browser routing blocks external requests and sockets.

```sh
node --test client/tests/fixtures/korean-composition.test.mjs
python3 client/tests/browser/check_korean_cross_surface.py
python3 client/tests/browser/check_korean_cross_os.py --synthetic > korean-cross-os.json
```

The new capture checks the complete RemoteInput batch after every fixed step. Its
JSON includes ordered text commits for CDP composition, candidate replacement,
duplicate notifications and consecutive identical commits, a surface toggle and
simulated language switch, cancellation, and simple and compound syllable finals.
Only the checked text and fixed case names appear in the output.

On Linux with Python's Tk module, Xvfb and xauth installed, use a fresh isolated
display. Provide the capture file locally.

```sh
xvfb-run -a -s '-screen 0 640x480x24 -nolisten tcp' \
  python3 client/tests/fixtures/receive_hangul.py --synthetic < korean-cross-os.json
```

The receiver validates the entire input against the fixed case names, text values,
order, and counts before creating Tk. It inserts directly into a withdrawn Text
widget and compares the widget contents with the editor model at every insertion
and case boundary. Success reports `matched: true`, six cases, nine commits,
and final text `한글솔가가A밤각닭`. Missing opt-in or a malformed or modified
trace fails. The display syntax check permits local X displays. Use the
`xvfb-run` command to provision the isolated display.

This standalone replay covers CDP and synthetic DOM notifications plus Tk text
insertion. Real OS IME candidate UI, physical input, Rete transport, and the
target application remain separate acceptance checks.
