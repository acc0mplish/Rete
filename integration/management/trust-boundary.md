# PRD-581 organization and relay trust boundary

From the repository root, run the local management scenario with Node 26.

```sh
node --test integration/management/trust-boundary.test.mjs
```

Two synthetic installations in different sites use the registry, checkpoint
ledger and revocation APIs against separate temporary SQLite stores. The old
organization key is retired only after both sites report the new target key.
The test rejects the old rollout configuration and old-revision reports,
checks that a replacement generation needs a fresh termination receipt, and
compares the unaffected site's persisted relay status and management certificate
metadata across the replacement.

The management scenario compares report-binding fingerprints, relay observation
status and supplied certificate expiry across organization rotation and
revocation. Registry input rejects synthetic session key, screen and file
markers at the report and nested observation boundaries. Checkpoint, revocation
and termination inputs also reject those fields. The test checks exact columns
for the relevant trust, relay and certificate tables and scans stored values in
all three databases for the markers.

## Independent relay verification

From the repository root, run the existing relay commands in one shell. The
checked activation must succeed before Cargo runs.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
cargo test --locked --offline -p rete-link --features client --test relay_trust_boundary
cargo test --locked --offline -p rete-link --features client --lib net::tests::relay_pin_mismatch_preserves_trust_failure -- --exact
cargo test --locked --offline -p rete-link --features client --lib net::tests::mapping_uses_the_same_udp_port_and_pins_the_primary_certificate -- --exact
```

The integration target covers explicit and remembered pins, including a
loopback certificate mismatch that leaves the remembered pin intact. The
unit tests cover explicit mismatch and matching versus mismatching certificates
for the relay mapping path. These Cargo cases use their own synthetic fixtures.

The Node scenario runs without sockets. It supplies report fingerprints,
expiry, and a synthetic termination evidence reader directly. Live mTLS,
relay TLS during a management rotation, real host termination, and operational
trust changes require separate evidence. Test execution is pending.
