# Isolated Linux guest fixtures

PRD-664 / #104 exercises a fixed 65-frame pen stroke through Linux uinput
and an independent evdev reader. The optional #109 USB mode exercises
two synthetic voltage records through an emulated FTDI serial device.

## Run locally

Use POSIX Python 3.10 or newer, Node.js 24.2 or newer, Docker with a
local daemon socket, and a QEMU build with ARM64 TCG and
socket chardev FD support. Put trusted tool installations on PATH.
The prepared local image must provide ARM64 Ubuntu 24.04, the staged
kernel and modules for 6.8.0-163-generic, and the utilities in Dockerfile.
Docker must be able to execute ARM64 containers. The runner uses an empty
Docker config and the default local socket unless the environment provides
an explicit endpoint, for example
`DOCKER_HOST=unix:///Users/your-user/.colima/default/docker.sock`.
The explicit path must be absolute, contain no symlinks, and name a socket
owned by the invoking user. Only Docker client subprocesses receive it.

Set `TMPDIR` to an existing absolute directory on DEV-Cache to keep host
artifacts there. The runner resolves that directory and creates an
owner-only workspace inside it. An unset `TMPDIR` uses Python's default.

From the repository root, when fixture execution is authorized:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
python3 client/tests/fixtures/isolated-linux/verify_guest.py pen
```

With the sibling USB assets in place:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
python3 client/tests/fixtures/isolated-linux/verify_guest.py usb
```

USB requires `serial-vm/sample.mjs --synthetic` to output exactly these
two LF-terminated records and `serial-vm/serial-guest.c` to flush
`RETE_USB_READY` as its first stdout line when ready to read, then emit
`RETE_USB_PASS` after both records are accepted.

```jsonl
{"milliunits":1234,"unit":"volt"}
{"milliunits":2345,"unit":"volt"}
```

The generator emits the same frames admitted by the approved session.
The runner validates stdout before building and passes those original bytes
to the private socket after the complete READY line. Failed generation,
including empty output from a revoked session, stops before boot. The
guest independently checks FTDI identity and both received records.

## Opt-in transport tests

From the repository root:

```sh
python3 -B -m unittest discover -s client/tests/fixtures/isolated-linux -p test_guest_transport.py
node --experimental-strip-types --test client/tests/serial-vm.test.ts
```

The Python tests use an anonymous console pipe, a fake send endpoint,
and stubbed generator results. The Node tests exercise the real synthetic
generator and session approval, revocation, and replacement. These commands
need no Docker, QEMU, network, or devices.

## Rebuild the local image

Use the prepared tag for normal runs. Only rebuild when repository
access for signed Ubuntu packages and the Ubuntu base image is authorized:

```sh
docker build --platform linux/arm64 --tag rete-isolated-guest:local-679 \
  client/tests/fixtures/isolated-linux
```

Keep the image local. The recipe extracts `linux-image-unsigned` and matching
`linux-modules` and `linux-modules-extra` packages for the pinned ARM64
generic ABI from the signed Ubuntu repository. It runs no kernel package
installation hooks.
It requires apt indexes retaining the pinned ABI. Ubuntu base and
toolchain updates can change image bytes. The runner inspects the local
tag once and uses the returned SHA-256 ID with pulling disabled.

## Isolation and result

Node stages only fixed repository inputs in a private workspace. The
runner checks their file types and modes, validates the exact wire data,
and checks snapshot and artifact hashes across the build handoff.
The hashes check consistency within a run. Use a trusted checkout and
prepared local image. Docker receives a fixed input archive on stdin,
runs as UID/GID 1000 with a read-only root and private tmpfs, and returns
a fixed three-member archive on stdout. Docker needs its local daemon
connection. The build container has networking disabled.

QEMU uses ARM64 virt, Cortex-A72 and TCG. The guest has no NIC, shared
host files, disks, host input devices, USB passthrough or port forwarding.
USB uses a private inherited socketpair. PID 1 mounts guest pseudo-filesystems
and starts the verifier as a direct child. The pen trace is mode 0444.
The verifier must exit zero and emit its mode's pass marker exactly once.
Pen requires `RETE_PRD664_PEN_V1_PASS_65_FRAMES`. USB requires
`RETE_USB_READY` followed by `RETE_USB_PASS`. The runner also requires one
PID 1 success line and a clean QEMU exit within 120 seconds. Kernel panic,
input mismatch, missing assets and timeouts fail the run. Guest failure
diagnostics surface only predefined verifier messages and fixed status fields.

The result covers synthetic fixture behavior only. Real devices,
Windows Ink, deployment and release acceptance require separate evidence.
