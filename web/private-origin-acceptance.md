# Private Serve acceptance fixture

PRD-597 joins the test-only Serve policy and organization authority to the
private-origin HTTP middleware and the existing Unix socket session registry.
The fixture supplies private HTTPS, loopback backend and peer addresses,
password verification, and host approval of a target and exact tab revision
as trusted test inputs. Requests run through the Axum router in process.
The upgraded transport is modeled by anonymous connected Unix streams.

The lifecycle checks ordinary GET without an Origin, WebSocket requests with
missing, wrong, insecure, and exact Origins, public Funnel and non-loopback
denials, cross-operator handoff denial, and single successful consumption.
It proves both operators have live streams before a role revoke, then reads
literal EOF before any queued data from the revoked stream. Registry counts
and a rejected pending handoff check grant removal. The unaffected operator
receives another payload on the same stream. The bridge case independently
checks exact target binding and identity replacement in a same-name tab.

Run from the checkout root on Unix with the locked dependencies present in
the local Cargo cache:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
export CARGO_TARGET_DIR=/Volumes/DEV-Cache/Rete/targets/lanes/CMP-16/web &&
cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web private_origin::serve::
```

Expect the `private_serve_handoff_and_role_revocation` and
`socket_handoff_binds_target_and_same_name_tab_revision` cases to run.
For the existing socket fixture regression suite, repeat activation in the
same shell or use the shell already activated successfully:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
export CARGO_TARGET_DIR=/Volumes/DEV-Cache/Rete/targets/lanes/CMP-16/web &&
cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web identity::socket_guard_tests::
```

Coverage is limited to synthetic ingress metadata, HTTP admission, the
in-memory approval model, and local stream I/O. TLS negotiation, a browser
WebSocket upgrade and framing, external login and approval, deployed Serve or
Funnel configuration, and production revocation are outside this fixture.
