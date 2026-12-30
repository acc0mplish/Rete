# Organization browser sessions

PRD-562 exercises a test-only adapter over OrganizationAuthority. An out-of-band
synthetic provider maps fixture assertions to server-configured controllers.
The authority must already have registered the controller. The adapter
accepts HTTP Cookie and Set-Cookie headers. In-memory tests and
the PRD-607 loopback fixture share the adapter.

The session cookie is host-only, Secure, HttpOnly, and SameSite=Strict with
Path=/. Responses use no-store. The cookie carries a process-local 256-bit
random session identifier encoded as lowercase hex. Server state binds it to
a controller and its login epoch.
Successful login rotates the identifier and ends the previous browser epoch.
Re-login to the same controller also invalidates that controller's prior epoch.
Missing organization cookies allow a fresh login. Malformed or repeated
organization cookies across any Cookie headers reject login and logout before
either account changes. Personal cookies remain independent.

Replacement consumes a live organization cookie exactly once. A stale or
replayed cookie returns 401 without Set-Cookie so a delayed response cannot
erase the winning session. Check for a newer login first. If the browser
still holds only the stale cookie, remove just __Host-rete_org and start
a fresh provider login. Keep rete_auth intact.

Logout ends the current epoch and expires only the organization cookie. Role
revocation removes the actor's registrations, sessions, and recent history.
History records up to 20 distinct recently used controller names per
organization, issuer, and subject. Account lookup exposes the registered public
key and that actor's history.

The tests cover rejected login and cookie inputs, old tabs and grants, account
and device history isolation, and the existing personal password cookie through
the production HTTP router in memory. On Unix the lifecycle test uses anonymous
Unix stream pairs to check EOF, queued frame discard, rejected grant replay, and
continued traffic for an unrelated account.

## Host-process preview (PRD-625)

Enable the default-off `organization-session-preview` Cargo feature to compile
the in-process `identity::organization_runtime` service. The host initializes
one runtime with its fixed registered organization, issuer, subject, controller
name, and existing controller identity. For each login, the host authenticates
that exact registration outside HTTP and passes a consumed `PreverifiedLogin`.
Request headers supply the existing cookie for replacement. Missing or
mismatched evidence rejects login. Random source failure or a collision with a
live session ID returns 503 before cookie or epoch changes.

The host uses the runtime for account lookup, tab binding, handoff, logout, and
role revocation. Tab and grant handles stay in the host. A grant binds one
tab revision and target for 15 seconds and can be redeemed once. The host
uses a server-side monotonic clock for issuance and redemption. Replacement,
logout, and revocation invalidate the affected tabs and grants and close the
in-process command channels. Role revocation disables login for that runtime.
The host owns authentication, HTTPS delivery, and policy event handling. The
feature adds no HTTP route. The assertion map and Unix socket adapters compile
only for tests.

## Chrome lifecycle fixture (PRD-607)

Each prepare response carries a fresh 256-bit credential in its private,
no-store body. The page keeps it in a JavaScript closure and sends it only
as a bearer header on same-origin view and pulse requests. Both routes
require the matching browser session and page credential. A sibling with
the shared cookie and the complete copied view URL receives 403, leaving
the grant pending. Keep credentials out of URLs, logs and shared storage.
This tests possession of a page secret, without defending against injected
script in the owning page.

The ignored Unix test uses a disposable in-memory certificate, an ephemeral
IPv4 loopback HTTPS listener, and five isolated Chrome contexts. It checks
two tabs sharing a browser cookie, replacement from a fresh context, logout,
pause and offboarding via synthetic role revocation, and stale cookie and
handoff replay. The HTTPS body reads from the authority-owned socket pair.
Chrome must receive a frame before each revocation and observe clean EOF
afterward. A controller with the same subject and a different issuer remains
live. The fixture uses a fixed view target and a fixed handoff clock. Personal
cookie checks use a synthetic sentinel. The production password cookie is
covered separately by the in-memory test.

Chrome first rejects the fixture certificate in an unpinned browser. A fresh
browser then allows the SHA-256 SPKI digest of the key used by the fixture
listener. Contexts permit requests only to the fixture origin, proxies and
service workers are disabled, and Chrome's resolver rejects all hosts except
`127.0.0.1`. Only the synthetic control account can trigger role changes.

From the repository root with DEV-Cache mounted and cached dependencies,
installations of Google Chrome and Python Playwright must already be available
to the test. Use the named filters below. The listing guards fail on zero
matches before execution.

```sh
set -o pipefail
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web \
    identity::browser_session -- --list |
    grep -Fx 'identity::browser_session_tests::provider_and_registration_required_before_cookie_rotation: test' &&
  cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web \
    identity::browser_session
```

```sh
set -o pipefail
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web \
    identity::browser_session_https_tests::browser_session_chrome_lifecycle -- --exact --ignored --list |
    grep -Fx 'identity::browser_session_https_tests::browser_session_chrome_lifecycle: test' &&
  cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web \
    identity::browser_session_https_tests::browser_session_chrome_lifecycle -- --exact --ignored
```

Provider integration, production pause/offboarding policy, and deployment
remain outside the fixture.
