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
python3 client/tests/browser/check_organization_teams.py --chrome
python3 client/tests/browser/check_team_receipt.py --chrome
python3 client/tests/browser/check_team_https.py --chrome
```

Use synthetic data only. Roster changes live in process memory. These checks
provide no evidence of production endpoints, permanent storage, real identity
provider integration or device support.
