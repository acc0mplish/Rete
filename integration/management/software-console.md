# PRD-572 synthetic software preview

The management build excludes the software panel, browser reader and stylesheet by default.
Set `RETE_MANAGEMENT_SOFTWARE_PROFILE=synthetic` for an opt-in build. Each build
requires a fresh or empty output directory so old assets cannot carry over.

The server remains off by default. Explicit synthetic dependency injection is required,
with an allowed organization, a current admin browser session and scope, and a
reporting policy, module decision, product grant and current consent. The server
does not use the build environment flag or open a collector. The acceptance launcher
requires `RETE_MANAGEMENT_SOFTWARE_RUNTIME=synthetic` before injecting the fixture
dependencies for its enabled run.

From the repository root with Node.js 26.x and local dependencies installed:

```sh
(cd client && node --test tests/management/software-profile.test.ts tests/management/software-build.test.ts tests/management/software-preview-reader.test.ts)
node --test integration/management/software-profile.test.mjs
```

For local browser acceptance, install Python Playwright, Chrome and OpenSSL.
Use two new absolute fixture directories and keep loopback ports 9443–9445 free:

```sh
OFF=/private/tmp/rete-prd572-off
ON=/private/tmp/rete-prd572-on
python3 integration/management/tests/setup.py "$OFF" &&
  python3 integration/management/tests/setup.py "$ON" &&
  (cd client && env -u RETE_MANAGEMENT_SOFTWARE_PROFILE node management/build.mjs "$OFF/ui") &&
  (cd client && RETE_MANAGEMENT_SOFTWARE_PROFILE=synthetic node management/build.mjs "$ON/ui") &&
  RETE_MANAGEMENT_SOFTWARE_RUNTIME=synthetic python3 integration/management/tests/acceptance/software_console.py \
    --config "$OFF/server.json" --enabled-config "$ON/server.json"
```

Both artifacts must keep OIDC login and client navigation usable. The enabled case
checks inventory and patch posture, viewer denial and stale login rejection. Both
modes probe the absent software report route over loopback mutual TLS.
