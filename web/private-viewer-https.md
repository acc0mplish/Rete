# Private viewer HTTPS browser fixture

PRD-616 uses the ignored Unix-only Rust test below. Run from the repository
root with DEV-Cache mounted, Google Chrome installed, and Python Playwright
available. Set `RETE_CHROME_PYTHON` to the absolute interpreter path if
`python3` does not have Playwright.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path web/Cargo.toml \
    private_origin::serve::browser::tests::private_viewer_chrome_https_wss \
    -- --ignored --exact --nocapture
```

The test binds ephemeral IPv4 loopback listeners and generates a TLS key,
certificate and synthetic cookie for the run. Chrome receives a single
fixture SPKI allowance and uses fresh contexts for en-US and ko-KR.
The Python denial client trusts the generated certificate directly.

Both routes require HTTPS. Serve requests go through the same
`ServePolicy::check` entry decision as the regular Rust tests. Serve compares
the configured backend and evidence with the bound listener address and
accepted peer, then checks the request target, Host and Origin. The fixture
gets its local address from the origin initialized at listener bind. A
production caller must supply trusted per-connection addresses and approvals.
Direct fixture mode continues to use the existing `PrivateOrigin` middleware.
Chrome verifies normal navigation and same-origin WSS payloads. The Serve
fixture issues and redeems a server-side handoff and reads the outgoing frame
from the transferred Unix socket. Replaying the handoff must close its socket.

The denial client checks exact statuses for incorrect and absent upgrade
Origin, incorrect navigation Origin, and missing credentials. It checks both
navigation and upgrade denials for public or unknown ingress, a non-loopback
backend, and missing operator approval, password verification or host consent.
Chrome also observes cross-origin and unauthenticated WSS rejection.

The sentinel page and socket exist in the test binary. The fixture uses
synthetic identities and does not cover production sign-in, deployed TLS
trust, or actual Serve/Funnel ingress.

Run the regular Serve decision, direct TLS regression and handoff tests from
the repository root.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path web/Cargo.toml 'private_origin::serve::'
```

## Organization session preview

PRD-642 adds a feature-gated handoff check. The host supplies private ingress,
connection addresses, password verification, consent, both tab revisions and
the pending grant. The request supplies the organization cookie, Host and
Origin. The check requires a registered account, matching tab revision and a
one-time grant for the selected target. A caller must stop socket traffic when
the returned session sender closes.

The ignored fixture starts separate ephemeral HTTPS loopback listeners for
direct TLS and Serve, each covering logout, disable and offboarding. Direct
TLS requires the verified origin from PrivateOrigin::protect. Serve also
requires ServePolicy::check. Both share the registered login and tab guard.
Disabling a device withdraws its registration in this single-controller
runtime, as does offboarding. Re-entry requires provisioning again.
Each listener hosts two synthetic registered controllers.
Chrome uses two contexts per listener and an extra tab sharing the affected
context's cookie. The fixture proves tab mismatch and grant replay refusal,
closure of the existing affected WSS, stale cookie refusal and a fresh
round trip over the existing unaffected WSS. Its POST controls exist only
inside the test binary. The default test continues to cover the original
direct and Serve fixture paths.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path web/Cargo.toml --features organization-session-preview \
    identity::organization_runtime_tests
```

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path web/Cargo.toml --features organization-session-preview \
    private_origin::serve::browser::tests::private_viewer_organization_chrome_https_wss \
    -- --ignored --exact --nocapture
```
