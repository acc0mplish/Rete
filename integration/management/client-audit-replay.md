# Synthetic client audit replay

From the checkout root, run the Node smoke test with a Node version that supports
`node:sqlite`. The smoke test uses the existing JavaScript fixture builder.

```sh
node --test integration/management/client-audit-replay.test.mjs
```

Opt in to the Rust-to-Node replay from the checkout root. Run this block in one
shell with DEV-Cache available and Cargo dependencies already cached.

```sh
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit $?
  set -o pipefail
  cargo run --offline --locked --quiet -p rete-audit --example management-sample |
    node integration/management/tests/client-audit-replay.mjs
)
```

The Rust example emits a fixed 35-record chain after checking in-memory
framing and detecting a truncated local tail. Node submits those exact
records through the synthetic registry collector. An invalid local replay
checkpoint fails before transport. A simulated disconnect and prefix-only
acknowledgment leave the client checkpoint unchanged. Replay then reconciles
the overlapping batch and trailing records, including a duplicate-only retry.

The scenario checks the collector sequence and full records, an independent
SQLite checkpoint ledger, and the projected search and export rows. It uses
temporary collector storage and simulated transport. File-backed client
storage failures, real network behavior, and production ingress are outside
this fixture.
