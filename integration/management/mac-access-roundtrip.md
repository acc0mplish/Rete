# macOS access round-trip

The native tests inject synthetic booleans into the existing permission
preflight and typed operation evidence into the pure readiness diagnostic.
The preflight matrix covers screen, Accessibility and event-post checks.
Readiness uses the newest operation-start ordinal for each permission in the
current device, enrollment generation and check sequence. Conflicting results
at the newest ordinal are unknown. Denial and restart-required override a
positive preflight. Success cannot upgrade a negative preflight.

Node compares the exact Rust exports with expected results and submits them
through the existing registry. Coverage includes late and stale observations,
denial, restart-required, preflight/use mismatch, replacement and restoration.
The registry report retains its existing format. Availability is diagnostic
and actual use stays unverified.

Run from the repository root on macOS with the default full client profile
and a Node version with `node:sqlite` support. The native exports use
create-new semantics.

```sh
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
  fixture_dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$fixture_dir"' EXIT
  RETE_MAC_ACCESS_EXPORT="$fixture_dir/checks.json" \
    cargo test --manifest-path client/src-tauri/Cargo.toml --lib mac_access_preflight || exit 1
  RETE_MAC_HOST_READINESS_EXPORT="$fixture_dir/readiness.json" \
    cargo test --manifest-path client/src-tauri/Cargo.toml --lib mac_host_readiness || exit 1
  RETE_MAC_ACCESS_FIXTURE="$fixture_dir/checks.json" \
    RETE_MAC_HOST_READINESS_FIXTURE="$fixture_dir/readiness.json" \
    node --test integration/management/mac-access-roundtrip.test.mjs \
      integration/management/mac-host-readiness.test.mjs
)
```

A standalone Node run exercises report validation and registry behavior.
Only tests that consume native exports skip when their fixture variables are
unset. These commands use synthetic observations and a local registry.
