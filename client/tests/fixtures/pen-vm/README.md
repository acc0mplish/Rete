# PRD-664 isolated pen fixture

Use a disposable QEMU aarch64 Linux `virt` guest with its own kernel, initial
namespaces, and trusted procfs, sysfs, and devtmpfs mounts. Boot via QEMU's device
tree with root compatible `linux,dummy-virt`. Provide no NIC, host input
passthrough, shared device mounts, or other process writing the fixture pen.
The guest uses Ubuntu arm64 Linux 6.8 with UINPUT and EVDEV built in. PID 1
mounts the filesystems and launches `/verify` as a direct child with no
arguments and stdout/stderr connected to the guest console. Add the literal
kernel command-line token `rete_fixture=pen-v1` once. Use an unquoted command
line.

## Prepare and check

From the repository root, with Node 24.2 or newer:

```sh
node --test client/tests/stylus-vm.test.ts
node client/tests/fixtures/pen-vm/pressure-stream.mjs --synthetic > /tmp/rete-pen-v1.trace
```

With Linux UAPI headers and a static aarch64 Linux GCC toolchain, stage the
guest executable from the repository root. Here `gcc` must target aarch64
Linux.

```sh
gcc -std=c11 -O2 -Wall -Wextra -Werror -static \
  client/tests/fixtures/pen-vm/pen-guest.c -o /tmp/rete-pen-v1-verify
```

Place the staged files at `/pen.trace` and `/verify` in the guest image. Use
ordinary read access to the trace and the guest init's existing access to
`/dev/uinput` and its newly created evdev node. The verifier changes no device
permissions. A successful run exits zero and emits
`RETE_PRD664_PEN_V1_PASS_65_FRAMES` exactly once. Treat a missing marker or a
nonzero exit as a failed proof.

## Exact trace

ASCII with LF line endings. The header is `rete-pen-v1`. Each following row
has six decimal integers separated by single spaces in the order
`x y pressure tiltX tiltY contact`. For zero-based indexes 0 through 63,
the row is `16 32 (index+1) (index-32) (32-index) 1`. The final row is
`16 32 0 31 -31 0` followed by LF and EOF. There are 65 data rows.

The producer dispatches a synthetic pointer down, 63 moves, and a pointer
up through the production surface listeners and `createStylusChannel`.
It reads the admitted application listener samples. The fixed raw pressure
is the square root of the desired normalized sample because the production
normalizer squares pressure. The CLI quantizes admitted pressure to 0–64
after checking the exact expected step within floating-point tolerance.
Imports produce no stdout. The direct CLI accepts only `--synthetic` and
ignores stdin. The Node test also withdraws policy after 32 admitted samples
and checks that the listener sees cancellation and no subsequent samples.

Before any input-device open, the guest checks platform, parent, device tree,
exact boot token, a loopback-only interface list, and byte-for-byte trace
content. It reads the validated rows into fixed storage. Its only writer
is the guest's uinput node. For observation it obtains the fresh pen's
`UI_GET_SYSNAME`, selects the single evdev child under that virtual sysfs
node, and checks the device number, name, and input ID. The separate evdev
descriptor must observe all expected changed fields at each of 65 SYN_REPORT
boundaries, including final pressure zero and released contact and tool
bits. Checks use bounded waits and reject extra queued events, timeouts,
and unknown events. No keyboard or mouse capabilities are registered.

The boot checks rely on the disposable guest and trusted init setup. They
provide no attestation against a modified kernel or fabricated mounts.
This covers the fixed production synthetic listener path and Linux evdev
delivery in the guest. It does not cover a GUI renderer, network transport,
physical tablets, host input, or Windows Ink. Anyone with image access can
supply the public canonical trace, so the guest marker proves the replay
and observation. The Node test checks production trace generation separately.
