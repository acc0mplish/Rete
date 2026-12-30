# Local organization workspace

Run from the integrated repository root. Prepare Node.js, OpenSSL with `req -addext`,
the locked dependencies in `client` and `integration/management`, Python 3 with Playwright
1.48 or later, and the matching Playwright Chromium binary. Headed mode also
needs a local graphical session. The runner uses installed client dependencies
and Chromium.

```sh
python3 client/tests/browser/check_organization_workspace.py
python3 client/tests/browser/check_organization_workspace.py --open
python3 client/tests/browser/check_organization_workspace.py --open --duty roster
python3 client/tests/browser/check_organization_workspace.py --open --duty devices
python3 client/tests/browser/check_organization_workspace.py --screenshots /path/to/existing/directory
```

Headed mode opens a signed-out screen. Select **테스트 계정으로 로그인** to
open the panels for the selected duty. Use **로그아웃** to end the session.
Close the tab to stop the runner. The headed wait expires after five minutes.
The local issuer signs a fixed subject and supplies synthetic MFA evidence.
All users and devices are fixtures. Production roles and grants are unaffected.

## Choose a duty

The launcher selects one test account before the HTTPS server starts. Start a
fresh runner to change accounts. The browser cannot choose a duty.

| Launch option | Account | Permitted work |
| --- | --- | --- |
| `--duty admin` (default) | `admin` | Both panels, scoped exports, role withdrawal and report controls |
| `--duty roster` | `roster-admin` | Read assigned members, assign a team and edit an alias |
| `--duty devices` | `device-reader` | Search assigned devices and view details including report status |

Restricted accounts use `--open` for manual checks. For automated checks, run
`python3 -B client/tests/browser/check_organization_duties.py` from the root.
The browser runs each restricted duty separately at 320px and 1280px.

After login, the page sends an empty same-origin POST to
`/synthetic/organization/duties` with the session revision. The server reads
the signed-in principal's current permissions without listing any members.
The response binds the duty to that principal, organization, directory sync
time and revision. Changes in binding, expired directory data or loss of
access end the workspace. Each operation checks authorization independently.
The device reader never requests the roster. The roster administrator never
requests devices. Only the default administrator can use the two controls
described below.

## Session checks

The default command launches headless Chromium. It signs in, signs out,
checks that the old cookie no longer works, signs in again and exercises
the device and team panels. The screenshot option writes both the sign-in
screen and the signed-in workspace at 320px and 1280px. Use an existing
empty directory.

One HTTPS server binds an ephemeral port on `127.0.0.1` and serves the
workspace bundle and the team, scoped-device, role and report endpoints.
These handlers share one synthetic directory and withdrawal store. A one-time request
header only issues a launch cookie for `/synthetic/organization/session`.
That endpoint accepts same-origin POST requests for session checks, login
and logout. Only explicit login issues the organization cookie. Both cookies
are Secure, HttpOnly and SameSite Strict. The UI keeps the session revision
in memory. Logout checks the revision and revokes the matching server
session. Reloading the page can resume a valid session. Chromium uses a
temporary profile and the ephemeral certificate's SPKI pin. The browser
blocks external page requests and WebSockets. Automation triggers directory
revocation through private stdin and receives an acknowledgement over stdout.

The runner removes its profile and assets on exit. Closing stdin stops the
server and triggers its fixture and TLS cleanup callbacks. The server also
has a six-minute lifetime limit.

## Permission review

Choose **권한 확인** on the viewer row. Review the named permission and
member before confirming. The viewer remains in the team after withdrawal.
The console allows no grant or undo. Reloading or signing back in during the
same run retains the restriction. A fresh runner creates a new test organization.

Run `python3 -B client/tests/browser/check_role_withdrawal.py` to exercise
the confirmation, receipt and access checks in Chromium. See the
[withdrawal contract and reproduction steps](../../organization-role-withdrawal.md).

## Device reporting

Open a single device and choose **보고 상태 확인** to review its registration
generation and reporting status. Pausing or resuming requires a separate
confirmation. The control only changes acceptance of status reports for the
current registration. See [reporting controls and verification](../../organization-report-control.md).
