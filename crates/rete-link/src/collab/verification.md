# PRD-564 local stream verification

Run from the Rete workspace root. The activation guard must succeed in the
same shell before Cargo runs. These commands use the workspace lockfile and
existing local dependencies.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked -p rete-link --lib --no-default-features --features session-collab 'collab::stream'
```

Compare builds and normal dependency trees with the feature disabled and
enabled. Check that the first tree has no Loro packages and that the second
includes `loro v1.21.2`.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo build --offline --locked -p rete-link --no-default-features &&
  cargo tree --offline --locked -p rete-link --no-default-features -e normal &&
  cargo build --offline --locked -p rete-link --no-default-features --features session-collab &&
  cargo tree --offline --locked -p rete-link --no-default-features --features session-collab -e normal
```

The three tests exercise production Room and Replica APIs over bounded,
unprivileged Tokio duplex streams with synthetic room data:

- An eight-byte stream stalls the send with no reader. Closing it mid-frame
  produces an EOF error and preserves the applied view. A new stream resumes
  from the last applied checkpoint. Reusing that checkpoint is idempotent.
  Loro metadata confirms the export depends on earlier operations.
- Gate denial and a foreign checkpoint emit no frame. A foreign room's frame
  is rejected before import. Receiver-side denial leaves the frame unread.
- A replaced membership rejects delayed intents and disconnects. The resumed
  member can update its own presence and queue entry while the peer's entries
  survive. An earlier frame arriving after convergence cannot restore stale
  state.

Local test and build results are pending. Coverage is limited to the trusted
stream seam and synthetic membership. Deployment, real authentication,
transport integration, and input authority are outside this verification.
