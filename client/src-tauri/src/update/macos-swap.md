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

Immediately before scheduling restart the updater rechecks the public
bundle ID, exact incoming version and codesign --verify --deep, then
checks the directory and backup identities again. Failed validation
blocks restart and attempts restoration without republishing a rejected
bundle if restoration fails.

Moves use `renameatx_np(RENAME_EXCL)` with open directory descriptors.
The kernel refuses to replace an occupied destination, including an
empty directory. Directory identity checks detect observed replacements.
Promotion failure restores into a vacant app path. Restart scheduling
failure rechecks the parent, transaction directory, original backup
and promoted bundle before withdrawal. A missing or replaced backup
leaves the promoted app in place. After withdrawal, restoration checks
the backup again. If restoration fails, the updater attempts to put
the verified new bundle back with the same exclusive rename. An
intervening destination blocks both moves.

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
Identity guards detect directory replacement around renames. They do
not provide a lock against arbitrary concurrent writers or detect
in-place edits to an otherwise identical directory. Handoff success
means the existing restart helper was scheduled. Actual launch remains
outside the transaction.

Run only the synthetic suite on macOS from the repository root:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --manifest-path client/src-tauri/Cargo.toml --lib macos_swap_tests::
```

The suite uses isolated temporary app directories and the production
exclusive rename path. Fault callbacks require no installer, shell,
disk-image mount, TCC action, app launch, or signing.
