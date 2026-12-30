# Linux profile recovery fixture

Use an offline Linux arm64 Docker image with Node.js 26, OpenSSL, arm64 dpkg tools and
runtime libraries for the desktop binaries. Prepare the locked Node dependencies under `integration/management/node_modules` before starting the offline container. Run as a nonroot user with no
capabilities, no new privileges and only loopback networking. Provide an
executable, writable, root-owned sticky `/tmp` for disposable private dpkg
roots. Keep host devices and the host package database outside the container.

The coordinator must independently pin the lowercase hex SHA-256 of the exact
trusted `index.json` bytes in `RETE_LINUX_BUILD_SET_SHA256`. Use a UTF-8 index
of at most 16 KiB. Bind-mount its directory read-only at `/opt/rete-fixture`
without nested or stacked mounts. All ten files must be regular files.

The index has exactly `{schemaVersion: 1, builds: [{profile, version, sha256}, ...]}`.
Include one build for each of the nine combinations of `agent`, `controller`,
and `full` with `0.5.7-local.1`, `0.5.7-local.2`, and `0.5.7`. Each entry's
lowercase hex SHA-256 pins the exact raw 64-bit little-endian AArch64 ELF
executable bytes. Supply each executable directly (no `.deb` wrapper) as
`<profile>-<version>` with no extension, for example `full-0.5.7`.
Each binary must support `--print-desktop-build`. The fixture packages the
verified ELF locally with gzip level 1 and limits each archive to 256 MiB.
Inside dpkg, the first hyphen in a version maps to `~`.

Public `install(bytes)` accepts only the exact `0.5.7-local.2` archive once.
Damage does not reopen installation. Only the owning authority can apply a
signed recovery proof. It rechecks the target, generation, downgrade permission
and expiry immediately before spawning dpkg.

From the repository root, export the pinned digest, the absolute fixture
directory `FIXTURE_DIR` and a trusted local image name `IMAGE`. Run in one shell.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  docker run --rm --pull=never --platform linux/arm64 --network none \
  --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges=true \
  --mount "type=bind,src=${FIXTURE_DIR:?},dst=/opt/rete-fixture,readonly" \
  --mount "type=bind,src=$PWD/integration,dst=/repo/integration,readonly" \
  --workdir /repo -e RETE_RUN_LOCAL_PACKAGE_FIXTURE=1 -e RETE_RUN_PROFILE_RECOVERY=1 \
  -e "RETE_LINUX_BUILD_SET_SHA256=${RETE_LINUX_BUILD_SET_SHA256:?}" "${IMAGE:?}" \
  node --test --test-reporter=tap --test-concurrency=1 \
    integration/management/update-profile-recovery.test.mjs \
    integration/management/update-profile-report.test.mjs
```

Require a passing run with all three profile subtests executed. Each passing
profile emits one JSON diagnostic with event `linux-profile-recovery`, actual
profile and version readbacks, health, and install counts. Expect `node-a` at
`0.5.7-local.1` with 2 installs, `node-b` at `0.5.7` with 2 installs, and
`node-c` at `0.5.7-local.2` with 1 install. The test also checks independent
damage and rejects modified proof bytes before recovery. Skips provide no
fixture evidence. Results cover synthetic Linux installations only.

## Recovery reports

PRD-741 to PRD-743 use the same package fixtures and two separately enrolled synthetic
clients per profile. The reporting test runs a private loopback management server with
ephemeral test certificates. It reads `--print-desktop-build` from the installed binary
only after verifying the package database and matching its pinned executable digest.
A damaged installation supplies no build evidence.

For each profile, both clients first report the initial version. After damage and
authorized recovery, the first client rolls back and the second moves to the fixed
build. The mTLS report endpoint receives the build records, then the test checks the
active assignment, registration generation, current report and corresponding history.
After a management server restart the stored records must still match. Separate cases
cover replay, certificate mismatch, obsolete generation and inconsistent records.

This verifies a registered build report in an offline fixture. The desktop startup,
user login, interactive remote session, deployment signature, and production fleet
health remain unverified.

## Private macOS swap reports

PRD-779 through PRD-781 cover a private synthetic swap on macOS and local
management ingress. Use Node.js 26 with the existing locked management
dependencies and OpenSSL already available. The normal test exercises the
parser and real loopback mTLS with synthetic rows. It skips the external
report case when both input variables are absent.

```sh
env -u RETE_MAC_RECOVERY_REPORT -u RETE_MAC_RECOVERY_SHA256 \
  node --test integration/management/macos-profile-recovery.test.mjs
```

For the opt-in run, use an existing trusted fixture set at the canonical path
`/Volumes/DEV-Cache/Rete/tmp/rete-mac-recovery.<suffix>/fixtures`. Export
`RETE_MAC_PROFILE_ROOT` to that directory and `RETE_MAC_PROFILE_SHA256` to the
independently pinned lowercase SHA-256 of its exact `index.json` bytes. The
owned fixture directory and its private parent use mode 0700. The index uses
0600 and lists each of the nine profile and version combinations. The raw
`<profile>-<version>` executables use 0700. Fixture versions are `0.5.7`,
`0.5.8-local.1`, and `0.5.8-local.2`. The Rust fixture checks each executable
against the pinned index, signs the isolated bundle ad hoc, and verifies the
bundle and signed executable identity before reading `--print-desktop-build`.

From the repository root on macOS, run the following in one shell. Keep
the Cargo log, scratch bundles, and report in the disposable private
directory printed on success.

```sh
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
  : "${RETE_MAC_PROFILE_ROOT:?}" "${RETE_MAC_PROFILE_SHA256:?}" || exit 1
  umask 077
  recovery_dir=$(mktemp -d /Volumes/DEV-Cache/Rete/tmp/rete-mac-report.XXXXXXXX) || exit 1
  mkdir -m 700 "$recovery_dir/scratch" || exit 1
  TMPDIR="$recovery_dir/scratch" \
    cargo test --manifest-path client/src-tauri/Cargo.toml --lib \
      update::install::macos_swap::macos_profile_tests::macos_report_tests::reports_verified_swap_builds \
      -- --exact --ignored --nocapture --format terse > "$recovery_dir/cargo.log" 2>&1 || exit 1
  RETE_MAC_RECOVERY_REPORT="$recovery_dir/report.json"
  awk '
    /^RETE_MAC_RECOVERY / { ++markers; sub(/^RETE_MAC_RECOVERY /, ""); payload = $0 }
    END {
      if (markers != 1 || payload == "") exit 1
      print payload
    }
  ' "$recovery_dir/cargo.log" > "$RETE_MAC_RECOVERY_REPORT" || exit 1
  digest_line=$(shasum -a 256 < "$RETE_MAC_RECOVERY_REPORT") || exit 1
  RETE_MAC_RECOVERY_SHA256=${digest_line%% *}
  export RETE_MAC_RECOVERY_REPORT RETE_MAC_RECOVERY_SHA256
  node --test integration/management/macos-profile-recovery.test.mjs || exit 1
  printf 'Private evidence directory %s\n' "$recovery_dir"
)
```

The collector requires a successful Rust run and exactly one marker, then
pins the report bytes including the terminal LF. The Node loader requires
a canonical absolute report path, an owned 0700 parent, and an owned 0600
regular file with one link and at most 16 KiB. Supplying one input alone
fails the opt-in case. Each profile uses an isolated registry and the
original certificate for `pc-1`. History sequences 1, 2, and 3 represent
baseline `0.5.7`, restored `0.5.7`, and fixed `0.5.8-local.2` at the same
registration generation. Require all three opt-in subtests to pass.

The result covers ad-hoc-signed fixture recovery and synthetic mTLS ingress.
Production installer signing, notarization, installation, app startup, and
fleet behavior require separate evidence.
