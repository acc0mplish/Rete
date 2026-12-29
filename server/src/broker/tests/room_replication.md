# PRD-576 synthetic room replication

The default-off `test-room-replication` feature enables SESSION 2 and
`rete-link/session-collab` for this fixture. The test uses an in-memory
broker on an ephemeral IPv4 loopback port. The host allowlists one
generated backend key, the backend pins the generated host key, and the
host admits that peer in view-only mode.

After key confirmation, the fixture peers use a private, read-only
envelope scope (extension 60576, wire 1, backend subsession 1). The backend
checks the typed `ModuleControl(Accept)` against the agreed fixture scope
before receiving data. Each connection has a distinct envelope generation
and accepts one room update. The host puts the exact framed
`Room::send_updates` bytes in `ModuleBulk(Data)`. The protected host bulk
lane carries them through the broker. The backend validates the envelope
scope and passes its received payload to `Replica::receive_updates` for
room and gate checks.

The backend applies the initial frame, retains its checkpoint, closes the
original QUIC connection, and waits for broker cleanup. It reconnects with
the resume token and the same keys, checks that the broker stops a stream
addressed to the old session, and applies the gap from the checkpoint.
The test checks prior-generation and wrong-subsession envelopes, a foreign
room, a denied gate, and replay on the current scope. It compares the
result with a fresh replica from a full local export and checks retired
membership, intent replay, and permission denial. One 20-second timeout
covers the scenario. The `rete-link` stream tests cover duplex behavior
separately.

Scope is local synthetic replication. Production backend authentication,
deployed module registration, deployment policy, and real participant
access remain unverified.

## Run from the repository root

Run each block in a shell with DEV-Cache mounted.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked -p rete-server --features test-room-replication broker::tests::room_replication::room_replication_reconnect_with_authenticated_relay -- --exact
```

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo tree --offline --locked -p rete-server -e normal &&
  cargo tree --offline --locked -p rete-server --features test-room-replication -e normal
```

Expect the first dependency tree to exclude Loro and the opt-in tree to
include it.
