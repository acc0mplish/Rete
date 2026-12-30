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

Run the synthetic client regressions from the repository root.

```sh
node --test --test-name-pattern='RemoteSession' client/tests/session.test.ts
node --test client/tests/session.test.ts client/tests/console.test.ts
```

The client tests instantiate RemoteSession and use ConsoleLink's size dispatch
with a fake worker. They cover reused titles, IDs, first sequences and popout
labels, deferred binding, and decoder revisions across remounts. The worker
revision fences queued local size messages. The wire carries no independent
selection identity on video packets or input, so a packet indistinguishable
from current video at the receiver still depends on host sequencing. Native
window behavior, actual decoding, and transport remain runtime checks.

## PRD-828 owned Windows Graphics Capture lifecycle

From the repository root, review the fixture's source contract on any platform.
This command reads Rust source without starting the fixture.

```sh
node --test client/tests/window-share-owned-lifecycle.test.ts
```

Run the native case only in an approved isolated Windows lab with an unlocked
interactive user desktop, supported Windows Graphics Capture (WGC), and a
normal user process outside service and agent modes. Use a synthetic-only
session with no other windows over the fixture area. The case must reject a
missing or different opt-in, unsupported capture, and an unsuitable desktop
or process role before creating any windows.

On the isolated Windows workstation, use the Windows libtest executable
already cross-built for this revision and the matching runtime DLLs. Verify
their SHA-256 hashes against a trusted manifest obtained out of band before
running anything. Stop if verification fails. For any authorized macOS build,
follow the host Forge rules and require `source /Users/yong/DEV/Rete/.local/rete-forge/activate`
to succeed in the same shell before invoking Cargo or a harness.

In PowerShell, replace the placeholder with the verified executable's literal
absolute path. Explicitly opt in only for this case. Never run the full harness.

```powershell
$exe = 'C:\REPLACE_ME\client-libtest.exe'
$case = 'host::capture::window::tests::window_capture_owned_same_title_lifecycle'
$previous = $env:RETE_OWNED_WGC_LAB
try {
    $env:RETE_OWNED_WGC_LAB = 'synthetic-v1'
    $output = & $exe --ignored --exact $case --test-threads=1
    if ($LASTEXITCODE -ne 0 -or -not ($output -match '^test result: ok\. 1 passed; 0 failed;')) {
        throw 'Expected exactly 1 passed; 0 failed. Native behavior unverified.'
    }
    $output
} finally {
    $env:RETE_OWNED_WGC_LAB = $previous
}
```

Require one executed case and a passing result. Zero executed cases, a failed
prerequisite, and a timeout leave the native behavior unverified. A repeat uses
the same command in a fresh test process.

- Create fixed, nonactivating white and black `TestWindow` HWNDs in the same
  process with the same title. Select white by its owned handle. WGC must return
  a white center sample with black on top, and the overlap hit-test must refuse
  the point on white.
- Close white. Within a bounded wait, the old target must report closed and
  not ready. The old subscription must deliver no new frame from black or
  from a newly created window with the same title. Distinguish a previously
  published frame from a new delivery.
- Explicitly select the owned black HWND using a fresh target and subscription.
  Require a black center sample within a bounded wait.
- Release capture subscriptions and destroy all fixture-owned windows on exit.
  Keep pixel comparisons in memory and record only case outcome and failure
  stage. Keep titles, handles, and pixels out of diagnostics and artifacts.

The fixture uses only its own HWNDs. It must avoid window enumeration, pointer
movement, input injection, desktop locking, focus changes in other processes,
and display capture. Real lock transitions, global input behavior, production
session wiring, and transport remain outside this run. The source contract
checks wiring and selected source patterns. Native behavior requires the
Windows run above.
