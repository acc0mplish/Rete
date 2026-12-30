# Local KLIC organization teams

Wrap React `OrganizationView` in `TeamProvider` from
`client/src/components/management/teams/TeamPanel.tsx`. The provider supplies
`load(signal)` and `save(command, signal)` through its `transport` prop.
Without the provider, the team panel stays hidden.

## Roster and permissions

Search or filter the roster, select an eligible viewer, then confirm one change.
The signed synthetic OIDC authorizer checks the current admin session, MFA,
scope and `member.read` on each roster request. Each write also requires its
own permission.

- **Change team** uses `assign` with `teamId` and requires `member.assign`.
  Choose an eligible team or clear the assignment with `null`.
- **Edit alias** uses `edit` with `alias` and requires `member.edit`.
  Send `null` to clear the alias.

Both commands include the member ID and the snapshot's organization, principal,
scope revision and version. Reload after a stale version conflict (409) before
confirming another change. These local markers grant no roles or device access.

## Optional synthetic SQLite storage

Pass `persistence: openTeamPersistence(db, organizationId)` to
`createTeamRoster` using the same organization ID. Import the factory from
`organization/teams/storage/database.mjs` and supply a caller-owned
`node:sqlite` `DatabaseSync` connection. The caller selects and closes the
database. Omit `persistence` for process-local overlays.

The trusted synthetic server supplies the complete organization catalog and
`openTeamPersistence(db, organizationId, { catalogGeneration: 1 })`. The default
is 1. Keep the same positive safe integer across restarts for an unchanged
catalog. Increase it centrally for every addition, removal, restoration or
change to a team ID, site ID or group ID. Order and display labels do not
affect the digest. Never accept a generation or catalog from browser input.
Use a current, complete trusted directory for cleanup on every connection.

The first authorized load binds an empty database. Later upgrades require a
successful revision-checked commit even when no assignments need pruning.
Direct callers must commit dirty loads before using the result. Older
generations and conflicting catalogs at the same generation fail closed.
Schema v2 rejects legacy synthetic files. Use a fresh fixture database.

After session, scope and directory checks, the roster loads the current overlay
state. A successful change saves the overlay and its action/status audit in one
transaction. Storage and version conflicts return 409. Reload before retrying.
Only aliases and team assignments appear in the roster. Directory authority
still determines which accounts, teams and actions each login can access.

With a file-backed database, overlays reload when the trusted account and its
authority generation match. A valid roster read can persist cleanup of revoked,
disabled, replaced or promoted accounts and obsolete team references. Cleanup
needs a request with current authorization. Restoring a removed team does not
restore its old assignment. The database contains synthetic aliases, account
IDs and opaque bindings, so keep it private.

Roster versions and login bindings remain in memory. The same synthetic cookie
can be reused when replacing the roster and database connection while the
original login service and its authority remain valid. Replacing the login
service requires a fresh login. Recreating the directory with new generations
purges matching account IDs' old overlays on the next authorized load.

The signed storage suite uses an in-memory issuer and a temporary SQLite file.
It covers roster and connection replacement within one process, independent
readers, and directory and catalog changes. It does not establish production
identity, deployment, crash recovery or operating-system behavior.

## Three isolated browser checks

1. `check_organization_teams.py` injects a simulated transport to exercise the
   React panel, permission controls and failure states independently of Node
   authorization.
2. `check_team_receipt.py` bridges the panel to a Node fixture over pipes.
   The authenticated organization console validates signed synthetic OIDC
   claims and keeps its session cookie on the Node side. The check exercises
   assignment, alias editing, reload and denial after directory revocation.
3. `check_team_https.py` starts a private TLS server on an ephemeral
   `127.0.0.1` port. Chrome uses the fixture's certificate key pin. A one-time
   `X-Rete-Bootstrap` header on the first request to `/` lets the test server
   issue a synthetic `__Host-rete-session` cookie with `Secure`, `HttpOnly`
   and `SameSite=Strict`. Reload never issues another cookie.

The HTTPS check uses same-origin requests to `/synthetic/organization/teams`
with `X-Rete-Team-Action: read` for GET and `change` for JSON POST. Missing or
incorrect POST action headers return 403. Both confirmed changes survive a
page reload while the server runs. After directory authorization is revoked,
the next read returns 401 or 403, the panel removes roster controls and a
full page reload remains denied.

## Local commands

Run from the worktree root with Node 26, client dependencies, Python Playwright
and Google Chrome installed. The console suite already imports the timing tests.

```sh
node --test integration/management/organization-team-console.test.mjs integration/management/organization-team-https.test.mjs
node --test integration/management/organization-team-storage.test.mjs
python3 client/tests/browser/check_organization_teams.py --chrome
python3 client/tests/browser/check_team_receipt.py --chrome
python3 client/tests/browser/check_team_https.py --chrome
```

Use synthetic data only. The browser fixtures use process-local overlays. The
checks cover synthetic endpoints and provide no evidence of real identity
provider integration or device support.
