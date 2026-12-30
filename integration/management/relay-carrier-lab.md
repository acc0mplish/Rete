# Relay carrier TLS lab

From the repository root, run the fixture tests with an installed Node.js and
OpenSSL. The environment variable enables the loopback TLS test. Without it,
the same command runs the existing in-memory tests and skips the TLS case.

```sh
RETE_RELAY_CARRIER_LAB=1 node --test \
  integration/management/relay-carrier-lab.test.mjs \
  integration/management/relay-carrier-desktop.test.mjs
```

Run the standalone report with explicit opt-in.

```sh
node integration/management/tests/relay-carrier-lab.mjs --run
```

The lab creates one ephemeral self-signed certificate with a localhost DNS SAN
and removes its private temporary directory after loading the certificate and key.
The TLS client verifies the explicit test trust anchor, localhost identity, and
exact leaf certificate. The server binds IPv4 loopback on an OS-selected port.
Both TLS refusal cases stop before application admission. The application rejects
unsupported versions and denied policy, then handles only fixed synthetic frames.

Four admitted TLS connections use generations 1 through 4 in order. Each
measures 16 KiB and 256 KiB samples in each direction. At each size, a
reconnect first sends the exact screen body from its immediate predecessor
and requires a stale status and unchanged desktop state before sending its
current body. The report records the rejected generation per size
(`staleGeneration`, null on the initial connection).

Each size has a four-pixel in-memory desktop scoped to the connection.
After reading the screen body over TLS, the server validates all bytes and
uses one received byte to place a marker. After reading the input body over
TLS, the client validates all bytes and uses one received byte to select
the marked pixel in the same in-process fixture. A separate literal
expectation checks the pixel layout, selection, and exactly one paint and
one selection. The expectation does not supply the pixel or selection to
the desktop. This exercises fixed byte receipt and synthetic state changes
within one process. It does not measure an OS desktop, input injection,
remote display, or production relay.

The report includes TLS connect time, application admission time,
round-trip time, delivered bytes per direction, refusal counts, and total
time per reconnect cycle. Accepted round trips include full-body checks,
in-memory desktop updates, and the intentional response delay.

## Native QUIC baseline and offline comparison

On macOS or Linux, run from the repository root. Use the DEV-Cache activation
and capture the ignored test's aggregate. The commands below assume zsh.

```sh
setopt ERR_EXIT PIPE_FAIL
source /Users/yong/DEV/Rete/.local/rete-forge/activate
cargo test --locked -p rete-link --test carrier_baseline -- --ignored --exact carrier_baseline --nocapture |
  sed -n 's/^RETE_QUIC_BASELINE //p' > /tmp/rete-carrier-quic.json
node integration/management/tests/relay-carrier-lab.mjs --run > /tmp/rete-carrier-tls.json
node --test integration/management/relay-carrier-comparison.test.mjs
node integration/management/tests/relay-carrier-comparison.mjs /tmp/rete-carrier-quic.json /tmp/rete-carrier-tls.json
```

The QUIC fixture listens on an OS-selected UDP port at `127.0.0.1`. It uses an
in-memory certificate and its exact SHA-256 pin with the real `connect_signal`.
That client opens its usual wildcard-bound ephemeral socket and dials only
the fixture's numeric loopback address. The fixture handles fixed signal
hellos and fixed synthetic samples on one stream per connection. The version
probe uses a mismatched server hello. Three fresh client connections each
reject both generation-1 samples before accepting their generation-2
counterparts. The test is ignored in default runs.

The comparator reads two JSON reports without starting either fixture. It
checks schema, sample size and order, generation, refusal evidence, counts,
and finite timings. TLS must report distinct generations and a predecessor
refusal at each reconnect size. QUIC keeps its baseline generation sequence
and report schema. QUIC's `signalConnectMs` includes the transport handshake
and the Rete signal hello. TLS exposes separate transport and admission
timings. The comparison reports their sum as `connectionMs` alongside the
QUIC signal interval. TLS round-trip timings include a configured 10 ms
synthetic response delay. QUIC has zero configured delay. All timings are
raw fixture observations with different fixture work and delay, so the
elapsed sums do not isolate transport performance. Byte totals count accepted payloads per direction.
Protocol headers, handshake traffic, retransmissions, and rejected payloads
are outside those byte totals.

## Offline Linux restricted test

Run inside the dedicated offline Linux VM using the host harness's
`--network none` namespace and existing process socket policy. The harness
must provide working IPv4 loopback, no other interfaces, a non-root process
with no inheritable, permitted, effective, or ambient capabilities,
`no_new_privs`, and an existing unprivileged-port floor of 443 or lower.
Reserve `127.0.0.1:443` for the fixture and keep other guests and unrelated
processes out of the namespace. The host owns VM and namespace provenance.
The fixture checks the guest's observable UID, privilege, namespace,
interfaces, route devices, and port floor through process APIs and `/proc`.

The harness must deny the fixture's UDP socket setup/bind or the fixed UDP
send with `EACCES` or `EPERM` while permitting TCP loopback on port 443.
Enter the existing restricted socket policy before running either command below.
An offline namespace alone can allow loopback UDP. The probe binds on
loopback and attempts one fixed 16 KiB synthetic screen frame to
`127.0.0.1:443` over UDP if bind succeeds. The report records the actual
denied operation (`bind` or `send`) and errno. A successful send, timeout,
or other error aborts before TLS. This observation establishes policy
rejection of the fixture attempt. No UDP receiver or packet-loss count is used.

```sh
RETE_RELAY_RESTRICTED_LAB=1 node --test integration/management/relay-restricted-route.test.mjs
node integration/management/tests/relay-carrier-lab.mjs --restricted-test > /tmp/rete-carrier-restricted.json
```

The TLS server and client use the fixed loopback TCP port and the same
certificate, admission, generation, and desktop checks as the local TLS lab.
The fixture sends eight current screen bodies, six immediate-predecessor
screen bodies, and one fixed wrong-direction body. Only the eight accepted
requests receive full matching input bodies. Neither standalone mode takes
destination, port, route, or payload arguments. The restricted mode reports
only after all reconnects and their observations pass validation.

Compare using the existing two baseline reports. The third report adds
separately labeled elapsed sums across four connections and eight accepted
round trips, plus the elapsed sum of the three reconnect cycles. Those cycle
intervals already include connection and sample work. Compare matching
payload totals and refusal counts. These times describe local fixture
execution, including the configured TLS response delay.

```sh
node integration/management/tests/relay-carrier-comparison.mjs /tmp/rete-carrier-quic.json /tmp/rete-carrier-tls.json /tmp/rete-carrier-restricted.json
```

## Offline Linux GTK comparison

Build and run from the repository root in the dedicated offline Linux VM.
Use the existing restricted socket policy above for native acceptance and the
GTK lab. It must also allow local X11 Unix sockets. Reserve display `:97`
for this fixture and keep unrelated X clients and servers out of the guest.
Use preinstalled GTK3 development files, a C compiler, pkg-config, Xvfb,
xauth, Node.js, and OpenSSL.

Without opt-in, the standalone test reports an explicit skip.

```sh
env -i PATH=/usr/bin:/bin LC_ALL=C node --test integration/management/tests/relay-display/native.test.mjs
```

Run the following in a POSIX shell inside the isolated guest. The fresh home
and temporary directories stay inside the guest. `xvfb-run` supplies
`DISPLAY=:97` and its private `XAUTHORITY` to each command.

```sh
(
  set -eu
  export PATH=/usr/bin:/bin
  fixture_root=$(mktemp -d /tmp/rete-gtk.XXXXXXXX) || exit 1
  trap 'rm -rf -- "$fixture_root"' EXIT
  mkdir "$fixture_root/home" "$fixture_root/tmp"
  env -i PATH=/usr/bin:/bin LC_ALL=C /bin/sh -ec '
    gtk_flags=$(pkg-config --cflags --libs gtk+-3.0) || exit 1
    cc -std=c11 -Werror -Wall -Wextra integration/management/tests/relay-display/display.c -o integration/management/tests/relay-display/display-gtk $gtk_flags
  '
  env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$fixture_root/home" TMPDIR="$fixture_root/tmp" RETE_GTK_FIXTURE=1 \
    xvfb-run -n 97 -s '-screen 0 800x600x24 -nolisten tcp' \
    node --test integration/management/tests/relay-display/native.test.mjs
  env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$fixture_root/home" TMPDIR="$fixture_root/tmp" RETE_GTK_FIXTURE=1 \
    xvfb-run -n 97 -s '-screen 0 800x600x24 -nolisten tcp' \
    node integration/management/tests/relay-display/lab.mjs --restricted-display > /tmp/rete-carrier-gtk.json
)
```

Capture the Rust QUIC baseline on the same Linux VM in a separately
provisioned run with loopback UDP available, using the DEV-Cache commands
above. Keep both raw JSON files for offline comparison.

```sh
node --test integration/management/relay-display.test.mjs
node integration/management/tests/relay-display/summarize.mjs /tmp/rete-carrier-quic.json /tmp/rete-carrier-gtk.json
```

The final command reads the two reports offline. It reports milliseconds
for connection, accepted round-trip, and reconnect intervals. Each carrier
must account for 1,114,112 screen bytes and 1,114,112 input bytes. Per-size
and overall payload bytes per second divide accepted bytes by the sum of
accepted round-trip intervals in seconds. The bidirectional rate uses both
payload directions. Connection setup, stale refusals, and protocol overhead
are outside the rate calculation.

GTK round trips include rendering and input processing. QUIC uses its Rust
fixture and records zero configured synthetic response delay. Compare in the
context of VM scheduling, the restricted socket policy, and distinct
generation sequences (QUIC 1/2/2/2, TLS GTK 1/2/3/4). These figures describe
synthetic fixture performance in the VM. Production restricted networks
and equivalent-work transport performance require separate evidence.
