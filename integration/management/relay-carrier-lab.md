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
