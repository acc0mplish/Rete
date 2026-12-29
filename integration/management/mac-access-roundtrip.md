# macOS access round-trip

The Rust fixture injects only booleans into the permission preflight logic.
It covers both screen results and all combinations of Accessibility trust
and event-post preflight. The Node companion passes those exact results
through the current macOS report composer and in-memory registry decision.
Native false means unknown in the registry. Explicit denied and
restart-required diagnoses are exercised separately through the existing
diagnostic composer. The matrix covers permission readiness independently
for each operation. Session policy, screen capture and input delivery remain
outside this fixture.

Run from the repository root on macOS with the full client profile and a Node
version with `node:sqlite` support. Run the block in a subshell so the fixture
directory is private and cleaned up after use.

```sh
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
  fixture_dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$fixture_dir"' EXIT
  RETE_MAC_ACCESS_EXPORT="$fixture_dir/checks.json" \
    cargo test --manifest-path client/src-tauri/Cargo.toml --lib mac_access_preflight &&
    RETE_MAC_ACCESS_FIXTURE="$fixture_dir/checks.json" \
      node --test integration/management/mac-access-roundtrip.test.mjs
)
```

The Rust test fails if the export already exists. The Node test requires the
complete ordered Rust matrix when the fixture path is set. A standalone
Node run exercises the diagnostic matrix and recheck failures, and skips
the cross-component case when no fixture path is set. No host probe is included.
