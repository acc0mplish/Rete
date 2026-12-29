# PRD-542 synthetic audit evidence

Run from the repository root with Node 26.

```sh
node --test integration/management/audit-privacy-e2e.test.mjs integration/management/audit-synthetic-reconciliation.test.mjs
```

The privacy scenario uses the registry ingest and audit facade, which calls the
operator, query and export implementations. The fixture opens file-backed
SQLite databases for two organizations and an independent witness. It uses
synthetic devices, actors and timestamps. The existing reconciliation scenario
also exercises grant-scoped admin history through the operator.

The scenario checks rejection of each tagged field, exact public receipt and row
shapes, mixed and exact duplicate ACKs, the receipt-time query window, denied
role and foreign membership, and owner-bound export. A successful export must
persist its scoped admin receipt. A changed device record must block query,
export and witness verification. A changed surviving receipt time must block
witness verification and expiry. The expiry check reads confirmed evidence and
receipt ranges from the witness, checks actual collector row deletion, and
replays the original approved chain without restoring deleted rows.

The prior audit verification recorded 31 passing tests.

## Gaps

- Original PRD-542 evidence lacked site-only denial for an otherwise authorized
  admin because the other-site viewer also failed the role gate. PRD-543 adds
  that case at the operator-access boundary and wires it through the registry in
  Stage 2. At `ddcd9493`, the coordinator verified 46 targeted tests, including
  file-backed Stage 2.
- The witness verifies deletion boundaries and surviving receipt times.
  Historical policy values and individual expired receipt times are absent.
  The fixture supplies a retention duration directly.
- Search coverage uses device, generation and receipt time. HTTP, UI,
  production collection, and physical SQLite byte erasure are outside this fixture.
