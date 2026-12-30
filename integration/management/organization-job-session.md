# Synthetic signed organization jobs

Provide an optional synchronous `jobAudit(event)` to
`createAuthenticatedOrganizationConsole` to enable the in-process `jobs` API.
The audit callback must return the boolean `true` for a review to proceed.
Recovery audit is configured independently.

- `jobs.schedule(req, command)` returns an opaque job. A command contains
  exactly `organizationId`, `deviceId`, `action`, and `dueAt` in epoch milliseconds.
- `jobs.approve(job, req)` returns an opaque approval. The job is the input to
  the next step.
- `jobs.run(job)` returns a frozen `{ status: 'reviewed' }` after successful
  audit and live checks.

Scheduling and approval require distinct, current signed administrator logins
with MFA, directory permissions, and scope for the current target. Approval
also requires `request.approve`. The live inventory and registry must agree on
the target site, group, and installation generation. Execution checks both
original logins and the target before audit and again after a successful audit.
An approved, due execution attempt consumes the job. The authority window is
five minutes from scheduling.

This API returns a synthetic advisory verdict. It has no HTTP route, runs no
operational action, and uses no real credentials or device data. The fixture
uses signed synthetic OIDC, intercepted Fetch, a controlled authority clock,
and a temporary local registry. The audit and returned values must exclude
cookies, credentials, and raw tokens. Both site/group movement and same-ID
replacement are fixture-only registry changes.

From the repository root with Node 26, installed management dependencies, and
`openssl` available:

```sh
node --test integration/management/organization-job-session.test.mjs
```

The entry point also imports the audit failure and revalidation cases.
