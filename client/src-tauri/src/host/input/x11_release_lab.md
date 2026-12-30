# PRD-800 X11 release lab

Run manually in the coordinator's disposable Linux Docker guest only. The
coordinator supplies a guest with network mode `none`, UID 1000, no TTY, and
no host display, socket, or user-data mounts. The test checks the Docker marker
and loopback-only interfaces in `/proc/net/dev` and `/sys/class/net`. These checks do not attest to Docker configuration
or mount provenance. The coordinator owns those guarantees.

Before the test, the coordinator creates `/tmp/rete-x11-lab` (0700) and its
`authority` file (0600, at most 1024 bytes). Use one fresh, private 16-byte
MIT-MAGIC-COOKIE-1 record for display 97, with the guest's local address or
wildcard family. Start the following server as UID 1000 inside the guest:

```sh
/usr/bin/Xvfb :97 -nolisten tcp -screen 0 640x480x24 -auth /tmp/rete-x11-lab/authority
```

Wait for `/tmp/.X11-unix/X97` and `/tmp/.X97-lock`. The test checks the
filesystem listener and any matching abstract listener in `/proc/net/unix`
against the Xvfb process and verifies the filesystem socket peer. Set `RETE_XVFB_PID`
to the server's actual decimal PID in the guest, then run in the guest
from the repository root:

```sh
unset TERM WAYLAND_DISPLAY WAYLAND_SOCKET
export RETE_X11_RELEASE_LAB=isolated-v1 DISPLAY=:97
export XAUTHORITY=/tmp/rete-x11-lab/authority RETE_XVFB_PID
source ./.local/rete-forge/activate &&
  timeout 55s cargo test --locked --offline --manifest-path client/src-tauri/Cargo.toml --lib \
    host::input::thread::protected_delivery_tests::x11_release_lab::isolated_x11_protection_releases_held_controls \
    -- --ignored --exact --test-threads=1
```

Require exit code 0 and a test summary of 1 passed and 0 ignored. The
coordinator discards the guest on exit. The probe uses its own authenticated connection
and blank fixture window, checks KeyA (X keycode 38) and left button (1)
transitions against X server state, and checks 250 ms of released-state
quiet. It retains only two input-state flags and emits no input payloads.
In isolated Linux ARM64 with disposable Xvfb, the protected delivery test ran
three separate times, each with 1 passed and 0 ignored. An additional 20
focused protection/thread tests passed. Other OSes, physical desktops,
local lock, and production were outside the lab and unaffected.
