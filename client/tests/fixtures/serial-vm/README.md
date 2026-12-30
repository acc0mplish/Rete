# PRD-665 virtual USB serial fixture

Run the Node generator on the host with a Node version that supports native TypeScript
type stripping (Node 22.18+). The only CLI argument is `--synthetic`. The generator
creates its own session and gates, attaches the registered synthetic descriptor, explicitly
approves that attachment, and checks the application measurement after each frame. It
uses fixed inputs and does not read stdin. Stdout is exactly these two lines, each ending
in LF, with no metadata.

```jsonl
{"milliunits":1234,"unit":"volt"}
{"milliunits":2345,"unit":"volt"}
```

From the repository root, run the Node tests or generate the wire bytes:

```sh
node --test client/tests/serial-vm.test.ts client/tests/serial-instrument.test.ts
node client/tests/fixtures/serial-vm/sample.mjs --synthetic
```

Build the guest verifier with ARM64 Linux GCC from the repository root on the build
machine. Install the resulting binary in the guest as `/verify`.

```sh
gcc -std=c11 -O2 -Wall -Wextra -Werror -static -o /tmp/rete-usb-verify client/tests/fixtures/serial-vm/serial-guest.c
```

Boot an isolated ARM64 QEMU Linux guest with networking disabled, a private virtual USB
serial instrument on xHCI, and the exact kernel command-line token `rete_fixture=usb-v1`.
Use virtual FTDI VID `0403`, PID `6001`, and serial `RETE-FIXTURE-665`. No USB
passthrough, physical device, external endpoint, credentials, or arbitrary payloads.
Guest init mounts `/proc`, `/dev`, and `/sys`, loads `ftdi_sio` and `xhci-pci`,
and runs `/verify` with no arguments as a direct child of PID 1.

The verifier rejects extra args, a missing fixture token, or any non-loopback interface.
It waits up to 10 seconds for `/dev/ttyUSB0`, verifies the tty device number and the port's
sysfs driver and USB identities, then opens the tty read-only and configures raw 115200.
After the guest console prints and flushes `RETE_USB_READY`, the host sends the two
unchanged generator lines over the private virtual instrument connection. Keep the
connection open and quiet until the verifier exits. The receive deadline is 10 seconds,
followed on completion by a 250 ms quiet check for trailing bytes.

The guest verifier accepts only an exact byte match, including order and LF terminators.
A successful guest run exits zero and prints one terminal `RETE_USB_PASS` line on the
console. A mismatch, timeout, or device or guard failure exits nonzero without that marker.
Retain the successful generator exit and exact bytes with the guest result for end-to-end
evidence. The Node test run covers the generator and session denials and withdrawal.
The guest run covers Linux enumeration, tty configuration, and transport of those bytes.
