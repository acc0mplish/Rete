# Windows updater process observation

In a native Windows PowerShell session, set `$testBinary` to the path of the
already-built desktop `rete_lib` unit-test executable. Run only the parent test.

```powershell
$env:RETE_PRD857_WINDOWS_PROCESS_TEST = '1'
try {
    & $testBinary --ignored --exact update::install::windows_process_tests::observes_self_child
    if ($LASTEXITCODE -ne 0) { throw "Windows updater process regression failed ($LASTEXITCODE)" }
} finally {
    Remove-Item Env:RETE_PRD857_WINDOWS_PROCESS_TEST
}
```

Confirm the harness reports one test run and one passed. A misspelled selector can
run zero tests and still return zero. Both tests are ignored by default. The parent
requires the exact argument list and explicit opt-in. It runs only the current
test executable with the exact ignored child selector, using a cleared child
environment with two fixture variables. The child accepts only the fixed exit
codes 0, 1, 259, and 740. Its arguments and environment cannot activate the parent.

Each child signals a fresh session-local Windows event before exiting. The parent
requires both that signal and the exact native exit status, so zero tests selected
in the child cannot pass as exit 0. The parent passes a separately owned process
handle to the desktop updater's `observe_process` and expects
`InstallerExited` for 0, `Install` with the numeric status for 1 and 259, and
`Declined` for 740.

The fixture uses only the test binary, process handles, and transient events.
Child standard streams are discarded. It does not run installers, external
commands, elevation, or network operations, and it does not access user data or
change configuration. This test exercises valid native process handles. Missing
handles, failed waits, and failed exit queries belong to the deterministic
observation tests. Shell launch, UAC, updater integration, and native runtime
results cannot be established by a cross-build.

## Offline kit checks

Use a private Windows x64 test directory and PowerShell 7.4 or later.
Before extracting the unsigned kit, compare the output of
`Get-FileHash -Algorithm SHA256 -LiteralPath ./Rete-Windows-Checks-x64.zip`
with the separately supplied hash. A digest alone cannot verify the publisher.
Keep the extracted files together, including the four runtime DLLs.
The templates in the repository lack the executable stamps and embedded DLL guard.

Run the first command for integrity checks only. It checks the adjacent
`Rete-InstallerTest.exe`, the DLLs and the directory contents and prints
`INSTALLER_PACKAGE_OK`. Use the second command only to request a local observation.

```powershell
pwsh -NoProfile -NonInteractive -File ./Check-InstallerResult.ps1
pwsh -NoProfile -NonInteractive -File ./Check-InstallerResult.ps1 -Observe
```

The parent runs the fixed self-child test for exit codes 0, 1, 259 and 740. It requires one selected test and a complete success summary. It never starts an installer. This check gives no evidence of actual rollback or post-install reporting.
Use an ordinary user account. Keep installation, elevation and service changes outside this check.
