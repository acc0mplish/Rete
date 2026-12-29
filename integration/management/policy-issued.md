# Local policy issue API

PRD-553 connects a synthetic registry to the existing policy release and
delivery controllers. Open the registry first and pass its SQLite path,
organization ID and registry handle to
`createPolicyIssued({ path, registry, organizationId, resolveLogin, clock })`.
Close the controller before closing the registry.

Mount `createPolicyIssuedHttp({ issued, origin, authenticate })` on an isolated
local listener. The handler returns false for unrelated routes.
`authenticate(req)` synchronously returns the opaque reference of the current
trusted local login, or null. It checks the request's session credential,
and the handler repeats authentication after reading the body.
`resolveLogin(reference)` synchronously reloads the current grant for that
specific login, including its organization, member, stable revision, grant
source, issue time and expiry. Revoke references when their logins end or are
replaced. Session references are unique per login and must never be recycled
or accepted directly as request parameters. The controller expects the
`synthetic-organization-policy` grant source. The listener's configured origin
is required on every request.

All commands use POST with JSON and exact fields.

| Path | Caller | Body |
| --- | --- | --- |
| `/local/policy-issued` | Requester | `{version, notBefore, expiresAt, restoreFrom, draft}` |
| `/local/policy-issued/{flowId}/approve` | Independent reviewer | `{}` |
| `/local/policy-issued/{flowId}/publish` | Original requester login | `{}` |
| `/local/policy-issued/{flowId}/deliver` | Original requester login | `{deviceId}` |
| `/local/policy-issued/{flowId}/acknowledge` | Original requester login | `{deviceId, digest}` |

The request returns an opaque flow ID, digest and canonical manifest. Share
that result with the reviewer for inspection before approval. The server
binds subsequent commands to the stored digest and original requester,
records the actual approving login and resolves both logins again during
publication. Delivery derives generation and version from the published
manifest. Acknowledgement checks the digest returned by delivery and records
a synthetic receipt. Flow state is process-local and capped at 1,024 entries.
Expired entries are pruned on new requests. SQLite publication and delivery
evidence persists, while restarting the adapter discards its flow handles.

Publication returns HTTP 409 with `{"code":"stale-preview"}` when the
target edit version no longer matches the draft. An otherwise valid reviewer
grant with a changed login revision returns HTTP 409 with
`{"code":"stale-policy-release"}`. A login that changes while reading the
request body returns HTTP 409 with `{"code":"stale-session"}`. After a target
edit, request a new preview with the current target edit version and obtain
independent approval for its new digest.

Local regression commands from the repository root, using Node with
`node:sqlite` support:

```sh
node --test integration/management/policy-issued.test.mjs integration/management/policy-issued-http.test.mjs
node --test integration/management/policy-release.test.mjs integration/management/policy-review.test.mjs integration/management/policy-restore.test.mjs integration/management/policy-delivery.test.mjs integration/management/policy-delivery-restart.test.mjs
```

The HTTP suite binds only to an ephemeral IPv4 loopback port, uses synthetic
cookie sessions, and writes a temporary SQLite registry. Production routing,
OIDC integration, signing, device propagation, and operation launch remain
outside this adapter.
