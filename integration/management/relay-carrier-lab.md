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
