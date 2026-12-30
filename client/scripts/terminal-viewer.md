# Opt-in terminal graphics viewer

This module renders remote RGB frames through the Kitty or Sixel terminal
graphics protocols and maps pointer input back to source pixels. It is an
opt-in module built on the existing `terminal-surface`, `terminal-graphics`
and `terminal-viewport` code. It does not import xterm, duplicate terminal
components, open a network connection or start a shell.

## Files

- `client/src/modules/terminal-viewer-entry.ts` - compile-time opt-in loader.
- `client/src/modules/entries/terminal-viewer.ts` - viewer factory and input sink.
- `client/src/lib/terminal-surface.ts` - attach, render and input authorization.
- `client/src/lib/terminal-graphics.ts` - Kitty and Sixel encoders.
- `client/src/lib/terminal-viewport.ts` - viewport zoom, pan and coordinate mapping.
- `client/scripts/terminal-viewer-build.mjs` - real Vite build path.
- `client/tests/terminal-viewer-build.test.ts` - included/excluded bundle checks.
- `client/tests/terminal-viewer-access.test.ts` - attach, render and input gates.

## Build

The default build is the excluded artifact. It compiles the loader with
`import.meta.env.VITE_RETE_TERMINAL_VIEWER` defined as `"0"`, verifies that
viewer modules, Kitty/Sixel encoder code and the dynamic import are absent,
and exits non-zero if any encoder marker is found.

```sh
node client/scripts/terminal-viewer-build.mjs
node client/scripts/terminal-viewer-build.mjs --out build/terminal-viewer-excluded
```

The opt-in build defines the flag as `"1"` and verifies that the viewer
entry, surface, graphics and viewport modules plus real encoder code are
present.

```sh
node client/scripts/terminal-viewer-build.mjs --enabled --out build/terminal-viewer-enabled
```

The script uses the Vite programmatic API and writes the emitted bundle to
`--out` (default `client/dist/terminal-viewer`). Relative paths resolve
under `client`. Use a new directory for each run. Existing paths and
symlinks are refused. It returns a JSON summary
with emitted files, module ids, dynamic import count and encoder markers.

## Runtime usage

Enable the module by setting `VITE_RETE_TERMINAL_VIEWER=1` at build time.
When it is not `"1"`, `loadTerminalViewer()` resolves to `null` and no viewer
chunk is emitted.

```ts
import { loadTerminalViewer } from "./src/modules/terminal-viewer-entry.ts";

const entry = await loadTerminalViewer();
if (entry) {
  const viewer = entry.createTerminalViewer({
    readState: () => ({ access, capabilities }),
    writeGraphics: (graphics) => terminalOutput.write(graphics),
    writeInput: (point) => pointerSink.send(point),
    language: "en",
  });

  const attached = viewer.attach();
  if (attached.ok) {
    viewer.render(frame, viewport);
    viewer.input(viewport, { x: displayX, y: displayY });
  }
  viewer.revoke();
}
```

`writeGraphics` receives the encoded Kitty or Sixel escape sequence.
`writeInput` receives only authorized source coordinates after the display
point is mapped through the viewport.

## Access conditions

Authorization is live and is required on attach and on every render and
input call. `readState()` is called each time so withdrawn grants take effect
immediately. All of these conditions must be true:

- `access.featureEnabled` - runtime setting enables the module.
- `access.policyAllowed` - organization policy allows graphics forwarding.
- `access.tier === "free"` - live free-tier entitlement.
- `access.senderCapable` and `access.receiverCapable` - both ends support it.
- `access.userApproved` - explicit user approval for this grant.

Terminal capabilities are checked on every call as well:

- `capabilities.outputIsTty` must be true.
- `capabilities.route` must be `"direct"`; `"multiplexed"` is rejected.
- `capabilities.kittyConfirmed` or `capabilities.sixelConfirmed` must confirm
  the selected protocol.

Kitty is preferred when both protocols are confirmed. `revoke()` is permanent:
subsequent attach, render and input calls fail with `revoked`, and nothing is
written after revocation.

## Diagnostics

Failures return `{ ok: false, reason, message }` with reasons `not-eligible`,
`revoked`, `multiplexed`, `unsupported`, `invalid-frame` or `invalid-input`.
Messages never include terminal control bytes. Render rejects malformed RGB
frames and mismatched viewports before encoding or writing. Input rejects
points outside the display or source bounds without calling `writeInput`.

## Tests

```sh
node --test client/tests/terminal-surface.test.ts \
  client/tests/terminal-sixel-palette.test.ts \
  client/tests/terminal-viewer-access.test.ts \
  client/tests/terminal-viewer-build.test.ts
```

The build test uses Vite directly to assert that the excluded artifact has no
viewer modules, no `a=T,t=d,f=24` Kitty header, no `P0;1;0q` Sixel header and
no `encodeTerminalFrame` export, while the enabled artifact has all of them
and no `@xterm` module.

## Opt-in emulator check

Use an isolated display and a direct TTY with a Sixel-confirmed WezTerm
(reproduced on 20260117) or a Kitty-confirmed Kitty session. With the viewer
enabled and explicitly approved, render a synthetic 192 by 96 RGB24 frame at
1:1 scale. Fill its 96 by 48 quadrants with red, green, blue and yellow in
reading order. Check that every quadrant is solid, including rows 0–5 and
48–53. Compare the colors and bounds across both emulators.

With a synthetic pointer source, feed the center of each quadrant through
the viewer and verify the source coordinates at the input sink. At zero
viewport origin and 1:1 scale, the expected points in reading order are
`(48, 24)`, `(144, 24)`, `(48, 72)` and `(144, 72)`. Repeat after zoom
and pan and compare against the expected source mapping. Revoke the viewer
and confirm it produces no further graphics or pointer output.
