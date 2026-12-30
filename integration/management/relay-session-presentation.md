# Isolated relay presentation (PRD-805 to PRD-808)

Use separate disposable Docker Linux guests on the same prepared image, one for
`tls443` (UDP blocked, loopback TCP 443 usable) and one for `quic` (loopback UDP
available). Each guest uses UID 1000, only the loopback interface, zero process
capabilities, and `NoNewPrivs`. Start with `DISPLAY` and `WAYLAND_DISPLAY` unset.
Provide offline FFmpeg, Xvfb, and the fixed synthetic corpus. Keep the host display,
devices, and real user data outside the guest. The private Xvfb window uses a fresh
authority cookie, verifies four pixel locations and one pointer location per round,
and is cleaned up with its temporary files. No clicks, keys, capture, or arbitrary
input are part of the experiment.

## Driver contract

Run `driver.py` as a script with one positional argument, the prepared
`restricted_session` executable. The Python parent checks guest isolation and
the pinned corpus, then runs the matching ignored Rust test with
`RETE_SESSION_PRESENTATION=isolated-v1`. The test filters are
`--ignored --exact restricted_tls443 --nocapture` and
`--ignored --exact restricted_quic --nocapture`. Unset or empty presentation
mode selects the existing V2 flow. Other nonempty values are invalid.

The child receives a connected unnamed `AF_UNIX` socketpair endpoint on stdin
and checks peer UID and parent PID. Both sides enforce hard deadlines. For each
generation 1 through 4, process side 64 then 256. Rust verifies the decoded
video envelope before sending `D` (type byte, u8 generation, big-endian u16
side, big-endian u32 length from 1 to 30000, verified H.264 bytes).
Python calls `view.present(generation, side, payload_bytes)` inside
`with private_view() as view` using `from display import private_view`.
Its ACK repeats the first four bytes exactly and permits Rust to emit input.
After validating the decoded MouseMove, Rust sends `I` (the same header
layout with type `I`, then big-endian u16 x and y). Coordinates are the
generation's quadrant center, top-left, top-right, bottom-left, bottom-right
in order. Python calls `view.point(generation, side, x, y)` and sends the
corresponding four-byte ACK only on success.

Unexpected bytes, order, timeouts, or display errors fail the run. The parent
captures bounded private child output, requires a successful exit and exactly
one `RETE_SESSION_VIEW_REPORT ` JSON marker, and emits one clean JSON line.
Failures print a static diagnostic without child output or input values.

## Run and compare

Use a prepared executable and the original nine-file corpus described in
[the session lab](relay-session-lab.md). The corpus index must have the pinned
digest below. Run from the repository root in each guest. Set `lab` to the
guest's carrier, `restricted_session` to the executable's absolute path, and
`evidence` to a canonical absolute private 0700 directory containing `corpus`.
Use fresh report files.

```sh
umask 077
export RETE_SESSION_LAB="${lab:?}"
export RETE_SESSION_CORPUS="${evidence:?}/corpus"
export RETE_SESSION_CORPUS_SHA256=f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2
python3 integration/management/tests/relay-session/presentation/driver.py \
  "${restricted_session:?}" > "$evidence/$lab.json"
```

Stage both successful reports and the original corpus in one private guest
directory with the same ownership and modes (0700 directories, 0600 files).
Set `evidence` to that directory and export the corpus variables as above.
The CLI reads TLS first and QUIC second and verifies the corpus index,
frame hashes and corresponding screen and input byte counts.

```sh
node integration/management/tests/relay-session/presentation/compare.mjs \
  "$evidence/tls443.json" "$evidence/quic.json"
node --test integration/management/relay-presentation.test.mjs
```

V3 adds `presentation: "xvfb-quadrants-v1"` to the V2 report fields and uses
`schemaVersion: 3`. The comparison identifies the result as
`measurement: "application-inclusive"`. `elapsedUs` includes FFmpeg decode
and the virtual display checks with their ACKs. Round goodput divides the verified
screen and input envelope bytes by that elapsed time. Connect and session-handshake
measurements retain their existing scope. Results apply to the fixed offline
guest experiment only.
