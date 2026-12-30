# Relay carrier TLS lab

From the repository root, run the fixture tests with an installed Node.js and
OpenSSL. The environment variable enables the loopback TLS test. Without it,
the same command runs the existing in-memory tests and skips the TLS case.

```sh
RETE_RELAY_CARRIER_LAB=1 node --test integration/management/relay-carrier-lab.test.mjs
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

The initial connection measures 16 KiB and 256 KiB samples in each direction.
Three fresh TLS connections to the same endpoint each reject the two previous
generation samples and measure the current generation. The report includes TLS
connect time, application admission time, round-trip time, delivered bytes per
direction, refusal counts, and total time per reconnect cycle. Round-trip time
includes the fixture's intentional response delay. Samples measure the local
fixture. Restricted-network acceptance and production carrier behavior require
separate validation.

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
and finite timings. QUIC's `signalConnectMs` includes the transport handshake
and the Rete signal hello. TLS exposes separate transport and admission
timings. The comparison reports their sum as `connectionMs` alongside the
QUIC signal interval. TLS round-trip timings include a configured 10 ms
synthetic response delay. QUIC has zero configured delay. All timings are
raw fixture observations. Byte totals count accepted payloads per direction.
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

The TLS server and client use the same fixed loopback TCP port and existing
certificate, admission, and generation checks. The two sizes for each of the
two screen generations and the fixed wrong-direction refusal probe define
the five client frame bodies. Accepted responses contain the matching
synthetic input bodies. Neither standalone mode takes destination, port,
route, or payload arguments. The restricted mode reports only after all
three reconnects and their observations pass validation.

Compare using the existing two baseline reports. The third report adds
separately labeled elapsed sums across four connections and eight accepted
round trips, plus the elapsed sum of the three reconnect cycles. Those cycle
intervals already include connection and sample work. Compare matching
payload totals and refusal counts. These times describe local fixture
execution, including the configured TLS response delay.

```sh
node integration/management/tests/relay-carrier-comparison.mjs /tmp/rete-carrier-quic.json /tmp/rete-carrier-tls.json /tmp/rete-carrier-restricted.json
```
