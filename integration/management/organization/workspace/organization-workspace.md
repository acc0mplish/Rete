# Local organization workspace

Run from the repository root. Prepare Node.js, OpenSSL with `req -addext`,
the client dependencies from the repository lockfile, Python 3 with Playwright
1.48 or later, and the matching Playwright Chromium binary. Headed mode also
needs a local graphical session. The runner uses installed client dependencies
and Chromium.

```sh
python3 client/tests/browser/check_organization_workspace.py
python3 client/tests/browser/check_organization_workspace.py --open
python3 client/tests/browser/check_organization_workspace.py --screenshots /path/to/existing/directory
```

The default command launches headless Chromium at 1280 × 900, signs in once
and runs `organization-workspace/journey.py`. The optional screenshots
directory is passed to that journey as an absolute `pathlib.Path`. Headed mode
opens the same signed workspace for manual use. Close the workspace tab to
stop the runner. The headed wait expires after five minutes.

One HTTPS server binds an ephemeral port on `127.0.0.1` and serves the
workspace bundle plus the existing team and scoped-device API paths. Both
API handlers use endpoints from one synthetic fixture. A one-time request
header bootstraps a Strict, HttpOnly, Secure session cookie. Chromium uses a
temporary profile and the ephemeral certificate's SPKI pin. The browser
blocks external page requests and WebSockets. Automation triggers directory
revocation through private stdin and receives an acknowledgement over stdout.

The runner removes its profile and assets on exit. Closing stdin stops the
server and triggers its fixture and TLS cleanup callbacks. The server also
has a six-minute lifetime limit.
