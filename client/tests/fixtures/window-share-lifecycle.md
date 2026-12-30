# PRD-615 synthetic window lifecycle

The Rust cases exercise the selection helper used by the Windows application host.
Synthetic native IDs and strings identify windows, pending input, and frames.
They cover exact offer lookup, a same-name replacement, lock, close, a fresh
offer for the same native ID, and rejection of stale or zero IDs.

From the repository root, run the helper without the Windows host or Cargo:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
window_share_test_dir=$(mktemp -d) &&
printf '#[path = "%s/client/src-tauri/src/host/application/selection.rs"] mod selection;\n' "$PWD" |
  rustc --edition=2024 --test - -o "$window_share_test_dir/selection-tests" &&
"$window_share_test_dir/selection-tests"
```

The helper cases cover ownership of pending data. Windows input cancellation,
capture shutdown, and receiver-side first-sequence filtering need separate verification.
