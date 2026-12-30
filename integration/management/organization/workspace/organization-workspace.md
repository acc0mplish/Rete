# Local organization workspace

Run from the integrated repository root. Prepare Node.js, OpenSSL with `req -addext`,
the locked dependencies in `client` and `integration/management`, Python 3 with Playwright
1.48 or later, and the matching Playwright Chromium binary. Headed mode also
needs a local graphical session. The runner uses installed client dependencies
and Chromium.

```sh
python3 client/tests/browser/check_organization_workspace.py
python3 client/tests/browser/check_organization_workspace.py --open
python3 client/tests/browser/check_organization_workspace.py --screenshots /path/to/existing/directory
```

Headed mode opens a signed-out screen. Select **테스트 계정으로 로그인** to
review the assigned devices and team members. Use **로그아웃** to end the
session. Close the tab to stop the runner. The headed wait expires after
five minutes. The local issuer signs a fixed administrator identity and
supplies synthetic MFA evidence. No password, real identity provider,
personal device or production organization is involved.

The default command launches headless Chromium. It signs in, signs out,
checks that the old cookie no longer works, signs in again and exercises
the device and team panels. The screenshot option writes both the sign-in
screen and the signed-in workspace at 320px and 1280px. Use an existing
empty directory.

One HTTPS server binds an ephemeral port on `127.0.0.1` and serves the
workspace bundle plus the existing team and scoped-device API paths. Both
API handlers use endpoints from one synthetic fixture. A one-time request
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
