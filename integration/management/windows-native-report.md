# Windows native ownership observations

The existing SCM service records system ownership after publishing
`SERVICE_RUNNING` successfully. Stop, shutdown, and service completion
clear ownership. An active console session advances the local session
generation on attachment or switch. SCM logon and logoff notifications for
the observed session track same-session relogin. An attached console alone
does not establish that a user logged in. Session changes retain the
service instance.

A tray owns the user scope after successful creation for a registered
per-user installation with no live system installation. Installation lookup
errors leave ownership unset. The tray clears its ownership on Tauri exit,
installer quit, or removal when stepping aside. A system-installation tray
never claims ownership. Each process instance has an opaque token. Raw WTS
session IDs stay inside the process, and local session generation is separate
from the management registration generation.

Only the synthetic adapter attaches an approved test registration ID and
an expected collector revision. It compares native observations with the
existing ownership CAS and collector using in-process callbacks and temporary
SQLite. It covers late admission after exit, registration replacement,
duplicate sequence rejection, result deduplication, and collector reopen.
The optional fixture is six records and capped at 256 bytes. The Node test
uses fixed reference records by default. The Rust tests run from the existing
desktop library test target on non-Windows CI. No CI environment variable
is needed.

## Local verification commands

Run from the repository root. Take the next step only after the previous
command succeeds. Set `RETE_FORGE_ACTIVATE` to the absolute path of your
local DEV-Cache activation script before using these commands. The portable
Rust command runs on a non-Windows host.

```sh
fixture_dir="$(mktemp -d)"
source "${RETE_FORGE_ACTIVATE:?Set the DEV-Cache activation script path}" &&
  rustc --edition 2024 --test client/src-tauri/src/winsvc/reporter.rs -o "$fixture_dir/reporter"
"$fixture_dir/reporter"
"$fixture_dir/reporter" tests::collector_fixture --exact --nocapture > "$fixture_dir/rust-output"
sed -nE 's/^test tests::collector_fixture \.\.\. //; /^(system|user),NATIVE,/p' "$fixture_dir/rust-output" > "$fixture_dir/observations"
test "$(wc -l < "$fixture_dir/observations" |tr -d ' ')" = 6
RETE_WINDOWS_NATIVE_FIXTURE="$fixture_dir/observations" node --test integration/management/windows-native-report.test.mjs
node --test integration/management/windows-native-report.test.mjs
```

For compile coverage of the native wiring on a configured Windows target,
the desktop check uses the repository's normal frontend assets and toolchain.
Use the same-shell DEV-Cache activation on the Rete development host.

```sh
source "${RETE_FORGE_ACTIVATE:?Set the DEV-Cache activation script path}" &&
  cargo check --manifest-path client/src-tauri/Cargo.toml --lib --locked --target x86_64-pc-windows-msvc
```

Native state remains in memory. Abrupt termination and Windows logoff paths
that bypass the app exit callback rely on process teardown. Real SCM and
tray delivery of lifecycle notifications requires Windows verification.

## Windows full-build readiness

`--print-windows-readiness ID GENERATION` emits one LF-terminated UTF-8 JSON
record from a Windows full build. The diagnostic uses Windows installation
metadata and a read-only Service Control Manager (SCM) service status query.
Tray and login session fields are always `unknown`. The diagnostic does not
inspect names, windows, credentials, user IDs, processes, interactive logins,
or tray state. It does not read app configuration or use the network.
Unsupported platforms and builds fail the flag with empty stdout and exit
before app startup.

Only the selected durable reporter owner can attach the optional
`readiness` Buffer. The sample binds to the report ID, generation, version,
and approved installation scope. Unknown installation evidence cannot
establish scope. A valid Windows preflight is required before merging.
The sample can supply install and service fields without displacing
conflicting known fields. The merged report retains measured architecture,
space, and required MiB. Dispatch checks sample freshness and clock
rollback while holding the existing owner fence. The mTLS transport and
registry remain responsible for authenticating and accepting the report.

From the repository root, run the synthetic cases with:

```sh
node --test integration/management/windows-readiness.test.mjs
```

To compare a Rust CLI specimen with the parser, set
`RETE_WINDOWS_READINESS_FIXTURE` to an explicitly provided local synthetic
fixture. It must contain exactly one JSON line and a final LF, with no
marker. Required specimen values are `pc1`, generation `1`, sample time
`1800000000000`, the version from `client/package.json`, and system scope
with service `running`. The parser comparison uses that fixed sample time.
The Rust unit test runs the CLI dispatcher with synthetic metadata and a fixed
clock. Extract its specimen from the test output after successful DEV-Cache
activation and Cargo execution.

```sh
fixture_dir="$(mktemp -d)" &&
  source "${RETE_FORGE_ACTIVATE:?Set the DEV-Cache activation script path}" &&
  cargo test --manifest-path client/src-tauri/Cargo.toml --locked --bin rete \
    windows_readiness::tests::emits_synthetic_windows_readiness -- --exact --nocapture \
    > "$fixture_dir/rust-output-ready" &&
  sed -nE 's/^test windows_readiness::tests::emits_synthetic_windows_readiness \.\.\. //; s/^SYNTHETIC //p' "$fixture_dir/rust-output-ready" > "$fixture_dir/readiness.jsonl" &&
  RETE_WINDOWS_READINESS_FIXTURE="$fixture_dir/readiness.jsonl" node --test integration/management/windows-readiness.test.mjs
```

```sh
RETE_WINDOWS_READINESS_FIXTURE=/absolute/path/to/synthetic-specimen.jsonl node --test integration/management/windows-readiness.test.mjs
```

The temporary loopback registry uses test certificates and SQLite.
The synthetic cases do not establish the behavior of a real Windows
installation, SCM access permissions, service transitions, login, or tray
state.

## Windows local readiness panel

Only the main console window in the Windows full desktop build can send
`invoke("host_state", { windowsReadiness: true })`, when the user starts the
read-only check in Settings. Routine host status queries use `host_state`
without this flag. Missing, malformed, or failed readiness replies are shown
as unknown.
The panel shows installation scope, SCM service status, this app's tray
registration, active console match, and authenticated local agent status.
Console match compares sessions and does not establish login or lock state.
Results expire 45 seconds after the request starts.

The local check does not change configuration, switch the report owner, or
send a report. The existing `--print-windows-readiness` v1 CLI emits a
report specimen bound to an ID and generation. The settings check displays
local status only and returns no IDs, user data, or paths.

Run the synthetic panel smoke test from the repository root after activating
DEV-Cache in the same shell.

```sh
source "${RETE_FORGE_ACTIVATE:?Set the DEV-Cache activation script path}" &&
  python3 client/tests/browser/check_windows_local_readiness.py
```

The smoke test uses Chrome with a stub callback and in-memory fixture responses.
It covers English and Korean at 320px and desktop widths. It provides no
verification of native Windows behavior.

## Offline readiness kit

Use a private Windows x64 test directory and PowerShell 7.4 or later.
Before extracting the unsigned kit, compare the output of
`Get-FileHash -Algorithm SHA256 -LiteralPath ./Rete-Windows-Checks-x64.zip`
with the separately supplied hash. A digest alone cannot verify the publisher.
Keep the extracted files together, including the four runtime DLLs.
The templates in the repository lack the executable stamps and embedded DLL guard.

Run the first command for integrity checks only. It checks the adjacent
`Rete-Readiness.exe`, the DLLs and the directory contents and prints
`READINESS_PACKAGE_OK`. Use the second command only to request a local observation.

```powershell
pwsh -NoProfile -NonInteractive -File ./Check-Readiness.ps1
pwsh -NoProfile -NonInteractive -File ./Check-Readiness.ps1 -Observe
```

The command calls `--print-windows-readiness local-check 1` using a synthetic device binding. It reads installation and service state. Tray and user session stay unknown. This cannot verify live session handoff or duplicate suppression.
Use an ordinary user account. Keep installation, elevation and service changes outside this check.
