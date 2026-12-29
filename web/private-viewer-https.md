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

Both routes require HTTPS and check the Origin with the Axum
`PrivateOrigin` middleware. Chrome verifies normal navigation and same-origin
WSS payloads. The optional Serve path evaluates synthetic server-side
evidence using `ServePolicy`, issues and redeems a server-side handoff, and
reads the outgoing frame from the transferred Unix socket before sending it
to Chrome. A replay of that handoff must fail and close its socket.

The denial client checks exact statuses for incorrect and absent upgrade
Origin, incorrect navigation Origin, and missing credentials. It checks both
navigation and upgrade denials for public or unknown ingress, a non-loopback
backend, and missing operator approval, password verification or host consent.
Chrome also observes cross-origin and unauthenticated WSS rejection.

The sentinel page and socket exist in the test binary. The fixture uses
synthetic identities and does not cover production sign-in, deployed TLS
trust, or actual Serve/Funnel ingress.
