# Pen pressure in a Linux drawing application

PRD-864 through PRD-869 extend the [isolated Linux fixtures](../isolated-linux/README.md).
The `pen-draw` mode uses a private, disposable ARM64 QEMU guest. It has no
NIC, host input device, host display, shared filesystems, or interactive
session. The separate `pen` and `usb` modes retain their previous behavior.

## Run

Verify the existing local ARM64 build image and the Docker context first.
Build the derivative once. The image build installs packages. The fixture
build and QEMU run use no network. Run each command only after the preceding
one succeeds.

```sh
docker image inspect rete-isolated-guest:local-679 --format '{{.Id}} {{.Architecture}}'
docker build --pull=false -t rete-pen-drawing:local-864 - < client/tests/fixtures/isolated-linux/Drawing.Dockerfile
docker image inspect rete-pen-drawing:local-864 --format '{{.Id}} {{.Architecture}}'
node --test client/tests/stylus-vm.test.ts
python3 -B -m unittest discover -s client/tests/fixtures/isolated-linux -p 'test_*.py'
python3 -B client/tests/fixtures/isolated-linux/verify_guest.py pen-draw
```

Record the image IDs for the run. The Ubuntu package repository can change
between builds. The runner resolves the local tag to an immutable image ID
before invoking the offline build. It checks the generated trace and input
hashes and admits only the expected bounded kernel and initramfs outputs.

## What is observed

The existing [synthetic pen generator](README.md) supplies 64 pressure
levels followed by release. The guest opens its own virtual pen twice for
reading and waits for the renderer before sending the first contact.
The original verifier checks its own evdev stream. The separate
`/draw-pen` program receives a read-only descriptor for the second stream
on stdin. Its standard output is a private progress pipe. It inherits no
writer. It uses libevdev and never reads the source trace.

The application paints one white row per contact in a 128 by 96 pixel
X11 window inside the guest. Pressure sets the row width. After each frame
it reads the whole window back and checks the geometry, every painted row,
the black margin and the release row. An extra or missing frame, a dropped
synchronization, an inconsistent pressure or tilt, a drawing error, a
timeout or a failed child exit fails the run.

A passing run prints `pen-draw guest passed`. The runner requires the
drawing-specific marker before guest success and checks QEMU exit status.
The original pen marker cannot satisfy drawing mode.

## Local evidence and limits

On 2026-12-30 the isolated application observed all 65 frames. A separate
temporary build painted every contact one pixel wider. The guest rejected
that run with no success marker. The original pen and USB modes also passed.
This demonstrates Linux uinput, libevdev and X11 pixel readback for the
fixed synthetic trace. Physical tablets, general desktop input routing,
network sessions, Windows Ink and release packaging remain separate checks.
