# Synthetic organization socket revocation

PRD-532 exercises the test-only organization authority in the web binary.
A successful one-time handoff inserts a connected Unix stream into the existing
session registry. The grant, tab revision, target, and login epoch checks apply
before the connection starts. Rejected handoffs drop the supplied socket.

Registry removal cancels the connection task. Cancellation drops its read and
write halves and its bounded outgoing queue without flushing. Bytes already
written to the kernel can still be read by the peer. Peer EOF or an I/O error
ends both halves. Normal authority cleanup reaps the disconnected session.

The Unix-only tests use anonymous Unix stream pairs and a current-thread Tokio
runtime. They verify peer EOF and failed writes after role revocation, login
rollover, and logout. They stage unread outgoing data immediately before
invalidation and require EOF without that data. They also check one-time
handoff replay, wrong tab and target, unexpected peer EOF, and continued I/O
for unaffected organization and personal connections.

From the checkout root on Unix, use a standard Rust toolchain with Cargo.
The checkout must include `web/Cargo.lock`, and the local Cargo cache must
already contain the dependencies pinned by that lockfile.

Run the socket suite:

```sh
cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web identity::socket_guard_tests::
```

Run the full identity suite to also cover the existing command-channel path.

```sh
cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web identity::
```

The cases use synthetic identities and anonymous socket pairs with no listener,
external traffic, browser session, or production service.
