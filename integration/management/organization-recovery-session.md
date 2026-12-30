# Synthetic signed recovery review

Pass a synchronous `recoveryAudit(event)` to
`createAuthenticatedOrganizationConsole` to enable its in-process `recovery`
API. The callback must return the boolean `true` after durably recording the
event. Omitting it preserves the existing console and authentication handler.

- `request(req, targetId, reason)` returns `{handle, requestedAt, expiresAt}`.
- `approve(req, handle)` replaces the request handle and returns
  `{handle, approvedAt, expiresAt}`.
- `finish(req, approvedHandle)` consumes the approval and returns
  `{advisory: true, checkedAt}` after audit and authority checks.
- `cancel(req, handle)` consumes either stage and returns `undefined`.

Use encrypted requests with the synthetic OIDC session cookie. Two signed
MFA administrator accounts with current `role.manage` and target scope are
required. Both are distinct from the target, which can also be an admin.
At request time the directory must have an eligible second admin. Approval
and completion recheck the original signed logins and live directory state.
Only the original requester login can cancel or finish.

Handles expire ten minutes after request creation. The in-memory store holds
at most 256 handles. It clears expired entries when accepting new requests
and denies requests at capacity. An owning login's finish attempt consumes
the approval before live revalidation and audit. The audit event contains
the action, check time and directory IDs. Cookie references stay in memory.
The reason and signed claims are excluded from audit and response.

The result is advisory. The API issues no login or recovery credentials and
makes no account or role changes. It has no HTTP route.

From the repository root with Node 26, installed management dependencies and
`openssl` available, run the loopback-only signed fixture:

```sh
node --test integration/management/organization-recovery-session.test.mjs integration/management/organization/oidc-console.test.mjs integration/management/organization-recovery.test.mjs
```
