# PRD-644 synthetic window lifecycle

The Rust cases exercise the Windows application's selection and request ownership
logic using synthetic IDs. They cover lock, close, same-title replacement, stale
requests, and pause. A manually polled stop future checks that the selected
resource is revoked before video shutdown finishes.

From the repository root, run the helper without the Windows host or Cargo:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
window_share_test_dir=$(mktemp -d) &&
printf '#[path = "%s/client/src-tauri/src/host/application/selection.rs"] mod selection;\n#[path = "%s/client/src-tauri/src/host/application/window_lifecycle.rs"] mod window_lifecycle;\n' "$PWD" "$PWD" |
  rustc --edition=2024 --test - -o "$window_share_test_dir/window-lifecycle-tests" &&
"$window_share_test_dir/window-lifecycle-tests"
```

From the repository root, check the Windows request wiring and sequence order:

```sh
node --test client/tests/window-share-session.test.ts
```

The wiring check covers session settings and clipboard acknowledgements during
invalidation, plus encoder shutdown before taking the new first-sequence boundary
and reporting it before capture starts. Windows input cancellation, capture
shutdown, and receiver-side filtering still need runtime verification. The input
request carries no selection ID, so these checks cover host-owned pending work.
