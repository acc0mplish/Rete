# PRD-670 isolated IBus Hangul capture and replay

Run from the repository root on Ubuntu 24.04 with `ibus`, `ibus-hangul`,
`dbus-x11`, `xvfb`, `xauth`, `python3-gi`, `gir1.2-ibus-1.0` and
`python3-tk` already installed. Use the system Python for GI. Run the
schema checks separately from the engine capture.

```sh
/usr/bin/python3 client/tests/fixtures/korean-ibus.test.py
```

## Linux engine capture

Run the following in a separate shell. The private session bus, Xvfb and
IBus socket live for this command. The daemon launches the installed
`hangul` component on demand from the system IBus component registry.
The temporary home and memory GSettings backend isolate engine defaults.
Keep the IBus config component enabled so the Hangul engine can connect.
Run with repository files accessible by absolute or current-directory paths.

```sh
xvfb-run -a -s '-screen 0 640x480x24 -nolisten tcp' \
  dbus-run-session -- sh -eu -c '
    umask 077
    RETE_IBUS_SANDBOX=$(mktemp -d /tmp/rete-ibus.XXXXXXXX)
    trap '"'"'ibus exit >/dev/null 2>&1 || :; rm -rf -- "$RETE_IBUS_SANDBOX"'"'"' EXIT
    export RETE_IBUS_SANDBOX
    export IBUS_ADDRESS="unix:path=$RETE_IBUS_SANDBOX/ibus.sock"
    export HOME="$RETE_IBUS_SANDBOX"
    export XDG_CONFIG_HOME="$HOME/config" XDG_CACHE_HOME="$HOME/cache"
    export XDG_DATA_HOME="$HOME/data" XDG_RUNTIME_DIR="$HOME/runtime"
    export GSETTINGS_BACKEND=memory
    unset IBUS_COMPONENT_PATH WAYLAND_DISPLAY
    mkdir "$XDG_RUNTIME_DIR"
    ibus-daemon --address="$IBUS_ADDRESS" --daemonize --panel=disable \
      --emoji-extension=disable --cache=none >&2
    attempts=0
    until [ -S "$RETE_IBUS_SANDBOX/ibus.sock" ]; do
      attempts=$((attempts + 1))
      [ "$attempts" -lt 50 ] || exit 1
      sleep 0.1
    done
    timeout 30s /usr/bin/python3 client/tests/fixtures/korean-ibus.py --synthetic engine
  ' > korean-ibus-linux.json
```

The Ubuntu 24.04 schema starts in Latin mode. Its switch keys include
`Hangul` and `Shift+space`, and its Hanja keys include `Hangul_Hanja` and
`F9`. The fixture sends `Hangul` through its private IBus input context
before the fixed `g k s F9 1` presses. It checks each visible preedit update,
reads candidate zero from the real visible lookup and requires exactly one
matching engine commit.
After selection, it switches to Latin and checks that IBus returns
unhandled for `g`, with no preedit, lookup or extra commit. The fixture drops
that event without inserting text. It switches back and verifies Hangul
preedit in the second lookup. It sends Escape, clears residual preedit using
BackSpace and requires the commit count to stay at one. All presses use
IBus input-context calls. The fixture checks the synchronous handled result
and pumps the GLib context for queued signals and expected state changes.
An observed `forward-key-event` fails with the current step label. Xvfb
provides the display namespace.

The bounded JSON uses fixed operations, code points for the preedit and one
engine-observed candidate in the basic CJK unified ideograph range. Candidate
order is supplied by the installed dictionary. The two lookups must agree
on the first candidate, and readers reject any inconsistent commit, changed
operation sequence, unsupported stage, duplicate field or oversized trace.
Only the checked first entry is recorded.

## Chrome and Tk replay

Copy the Linux JSON locally to macOS. Use installed Google Chrome, Python
Playwright with WebSocket routing, Node and the existing client/Vite dependencies.

```sh
python3 client/tests/browser/check_korean_ibus.py --synthetic \
  < korean-ibus-linux.json > korean-ibus-chrome.json
```

Copy the Chrome JSON back to Linux. Use a fresh Xvfb for the Tk editor.

```sh
xvfb-run -a -s '-screen 0 640x480x24 -nolisten tcp' \
  /usr/bin/python3 client/tests/fixtures/korean-ibus.py --synthetic editor \
  < korean-ibus-chrome.json
```

Chrome replays preedit, candidate confirmation and cancellation via CDP,
checking trusted composition updates, composition ends and the entire
RemoteInput outgoing batch. Tk checks the single insertion at both case
boundaries. The scope ends at those fixture boundaries. Native macOS input,
physical keyboards, real application focus and Rete transport are outside
this experiment.
