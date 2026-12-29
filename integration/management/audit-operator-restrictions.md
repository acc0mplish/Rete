# PRD-543 audit operator restrictions

Stage 2 connects `createRegistry(config, dependencies)` to the existing
`createOperatorAccess` resolver. Supply `auditLimit` as an own data property on
the trusted server-side creation dependencies. Regular config, member records,
and client input carry no resolver authority. Omitting the dependency preserves
established administrator access. An explicit invalid value, including
`undefined`, denies restricted access. The synthetic audit flag still gates
collection and query availability.

The resolver must read current authority for each preview and each export that
passes the existing owner and target checks. It receives the frozen request
tuple `{organization, site, group, actorId, login}`.

Return a synchronous plain record with the same five fields, an opaque string
`revision`, and boolean `canQuery` and `canExport`. The scope and identity must
match exactly. Use `null` when current authority cannot be established. Invalid
responses and exceptions deny access. Set `canQuery: true, canExport: false` for
query-only access. Change the revision whenever the applicable authority changes,
including when a policy is restored after an intervening change.

The resolver can only narrow existing permission. Export checks preview owner,
current administrator and target scope, live permissions, policy revision bound
to the group edit version, and the immutable audit source version before
releasing rows. The existing
permission-denial ledger and redacted export receipts record their respective
outcomes. The raw resolver revision is omitted from receipt scopes.

PRD-542 evidence covers synthetic ingest, privacy, expiry, and replay. Its
other-site denial also failed the role gate. PRD-543 Stage 1 exercises narrowing
directly through operator access. The Stage 2 file-backed SQLite fixture uses
`registry.auditQueries` to check scope for the same administrator across two
sites and multiple groups, live grant changes, and receipt binding.

Run the Stage 2 fixture and existing audit regressions from the repository root
with Node 26.

```sh
node --test integration/management/audit-limit-revision.test.mjs integration/management/audit-limit.test.mjs integration/management/audit-operator-access.test.mjs integration/management/audit-query.test.mjs integration/management/audit-export.test.mjs integration/management/audit-privacy-e2e.test.mjs integration/management/audit-synthetic-reconciliation.test.mjs
```

At `ddcd9493`, the coordinator verified 46 targeted tests, including the
file-backed Stage 2 fixture. Coverage uses synthetic registry data
and does not exercise a production authority provider, real SSO, or HTTP.
