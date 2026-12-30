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
command succeeds. The portable Rust command runs on a non-Windows host.

```sh
fixture_dir="$(mktemp -d)"
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  rustc --edition 2024 --test client/src-tauri/src/winsvc/reporter.rs -o "$fixture_dir/reporter"
"$fixture_dir/reporter"
"$fixture_dir/reporter" tests::collector_fixture --exact --nocapture > "$fixture_dir/rust-output"
sed -n '/^\(system\|user\),NATIVE,/p' "$fixture_dir/rust-output" > "$fixture_dir/observations"
RETE_WINDOWS_NATIVE_FIXTURE="$fixture_dir/observations" node --test integration/management/windows-native-report.test.mjs
node --test integration/management/windows-native-report.test.mjs
```

For compile coverage of the native wiring on a configured Windows target,
the desktop check uses the repository's normal frontend assets and toolchain.
Use the same-shell DEV-Cache activation on the Rete development host.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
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
  source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path client/src-tauri/Cargo.toml --locked --bin rete \
    windows_readiness::tests::emits_synthetic_windows_readiness -- --exact --nocapture \
    > "$fixture_dir/rust-output" &&
  sed -n 's/^SYNTHETIC //p' "$fixture_dir/rust-output" > "$fixture_dir/readiness.jsonl" &&
  RETE_WINDOWS_READINESS_FIXTURE="$fixture_dir/readiness.jsonl" node --test integration/management/windows-readiness.test.mjs
```

```sh
RETE_WINDOWS_READINESS_FIXTURE=/absolute/path/to/synthetic-specimen.jsonl node --test integration/management/windows-readiness.test.mjs
```

The temporary loopback registry uses test certificates and SQLite.
The synthetic cases do not establish the behavior of a real Windows
installation, SCM access permissions, service transitions, login, or tray
state.
