# PRD-635 signed synthetic update preflight

The campaign pins the exact synthetic product context, SHA-256 checksum and
Ed25519 public key at approval. The fixed package is a short text buffer.
Signing lives in the test fixture and uses a public RFC 8032 test seed.

Pass a synchronous reader as the sixth argument to
`campaign.cutoff(id, confirmation, live, reports, now, readPreflight)`. After the
cutoff fence and authority checks, the campaign calls the reader with
`{ attemptId, checkedAt, targets }`, where `targets` lists only approved IDs.
The reader must sample its local status source at that point and return
`{ attemptId, checkedAt, targets }` with rows shaped as
`{ id, generation, busy, artifact }`. Each artifact contains a bytes Buffer,
the full context object and a detached signature Buffer. The signed message
binds the package bytes and all context fields. The verifier uses its pinned
key. Read errors, stale or incomplete snapshots, busy targets and mismatched
packages stop the attempt. Retry requests carry their own attempt ID and
approved IDs. Earlier approvals with the legacy package pin must be recreated
in a fresh synthetic campaign.

Run the updated local suite from the repo root:

```sh
node --test integration/management/update-artifact.test.mjs integration/management/update-execution.test.mjs integration/management/update-signed-preflight.test.mjs
```

The binding, decision and execution-restart suites still include callers that
supply legacy precomputed evidence. Their positive cutoff cases require a
fixture migration outside this change's file ownership. This adapter only
checks a local synthetic package and records a campaign decision.
