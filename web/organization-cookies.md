# Synthetic organization browser sessions

PRD-562 exercises a test-only adapter over OrganizationAuthority. An out-of-band
synthetic provider maps fixture assertions to server-configured controllers.
The authority must already have registered the controller. Request headers
carry only an existing session cookie. The adapter uses HTTP Cookie and
Set-Cookie headers in memory and has no listener or production route.

The session cookie is host-only, Secure, HttpOnly, and SameSite=Strict with
Path=/. Responses use no-store. The cookie value is a synthetic process-local
session identifier. Server state binds it to a controller and its login epoch.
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

From the repository root with DEV-Cache mounted and dependencies cached:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked --manifest-path web/Cargo.toml --bin rete-web identity::browser_session
```

The in-memory cases exercise header handling and server state. Browser cookie
storage, TLS, real provider integration, and production deployment are outside
this fixture.
