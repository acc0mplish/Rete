# macOS update recovery

Each update creates a private sibling directory named `.Rete-update-<tag>`.
It holds the verified `.Rete-update-<tag>.app` and then the displaced
`.Rete-old-<tag>.app`.
The updater checks the installed bundle ID and version against the running
build. Immediately after ditto it opens the staged directory and keeps
that descriptor through handoff. Only a verified transaction can move
the original. The staged device and inode must match after verification,
before backup, before promotion and at the public path. Preparation
failure removes only an empty workspace. Inspect retained copies manually.

During swap verification, the updater freezes a SHA-256 fingerprint of
the original main executable's raw signed bytes, including the embedded
signature and its resource seal. It reads the fingerprint before and after
checking the original bundle ID, running version and code signature.
`CFBundleExecutable` must be a single safe basename. Fingerprint reads
use pinned directory descriptors, reject symlinks in the bundle path and
require regular metadata and executable files opened without blocking on
FIFOs. If original capture fails, automatic recovery is disabled. A verified
corrective upgrade can still proceed.

The incoming executable has a separate, mandatory SHA-256 fingerprint.
The updater reads it through the pinned staged directory before and after
checking the bundle ID, exact incoming version and codesign --verify --deep.
Immediately before scheduling restart it repeats those checks at the public
path, requiring both fingerprint reads to match staging, then checks the
directory and backup identities again. Failed validation
blocks restart. The updater withdraws a rejected promotion only after
validating the backup, and never puts a rejected promotion back.

Moves use `renameatx_np(RENAME_EXCL)` with open directory descriptors.
The kernel refuses to replace an occupied destination, including an
empty directory. Directory identity checks detect observed replacements.
Recovery checks the original directory identity, fingerprint, bundle ID,
running version and code signature before withdrawal, immediately before
restoring into a vacant app path, and again after publication. A backup
that fails validation before withdrawal leaves the promoted app in place.
This rejects a different signed build even when version and bundle ID
match. When validation after publication fails, the updater attempts to
move the backup aside. If restoration fails after a scheduling failure
and withdrawal, the updater attempts to put the verified new bundle back
with the same exclusive rename. It checks the incoming directory, staged
fingerprint, bundle ID, version and signature before and after this move,
even if the backup is gone. A rejected private candidate stays private.
If the public check fails, the updater attempts to withdraw only the pinned
incoming directory to its vacant staging path and reports put-back failure.
An intervening destination blocks each exclusive move.

If rollback fails, keep the transaction directory. The error reports
the primary failure, recovery errors, and paths to inspect. Candidate
paths may be missing or replaced. Verify bundle identities before
manual recovery. If the parent directory moved, inspect that
directory at its new location. Leave an independently installed app in
place while identifying the retained bundle. Startup cleanup only sweeps
downloads. Legacy sibling backups and abandoned transactions require
explicit inspection. A successful handoff cleans up its own backup
while the promoted app and backup still match their expected identities.

The moves are individually atomic. A filesystem interruption between
moves can leave the public app path vacant and the backup retained.
Each fingerprint anchors recovery to its on-disk executable observed at
swap verification. It does not identify the executable mapped into the
running process or establish a publisher or signing identity. The
fingerprint covers the main executable, with other content checked to
the extent covered by bundle signature verification. The sampled checks
and exclusive renames leave race windows under concurrent mutation.
Handoff success means the restart helper was scheduled. Actual launch
remains outside the transaction.

Run only the synthetic suite on macOS from the repository root:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path client/src-tauri/Cargo.toml --lib macos_swap_tests::
```

The marker suite uses isolated temporary app directories and the production
exclusive rename path. Fault callbacks require no installer, shell,
disk-image mount, TCC action, app launch, or signing. The ignored
`macos_profile_tests::` and `macos_backup_tests::` suites also use the
production bundle verification path with pinned private fixtures and
ad-hoc signatures.
