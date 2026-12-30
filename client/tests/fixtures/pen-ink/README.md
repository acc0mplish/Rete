# PRD-695 Windows Ink stroke fixture

This isolated Rust 2024 Cargo project receives the fixed trace from the sibling
`pen-vm/pressure-stream.mjs` producer. The producer uses synthetic events on a
local JavaScript `EventTarget` and the production stylus channel approved for
`host: "windows"`. The probe constructs a stroke in-process with
`Windows.UI.Input.Inking` and reads it back with `GetInkPoints`.

## Offline validation

From the repository root with Node 24.2 or newer:

```sh
node --test client/tests/stylus-vm.test.ts client/tests/stylus-ink-stroke.test.ts
```

The Node tests check the canonical producer bytes and verify that revoking
policy after 32 admitted contacts delivers cancellation as the final message.
The canceled capture cannot produce a complete trace.

Provision `Cargo.lock`, the toolchain, and cached dependencies before the
offline Cargo checks. On the Rete DEV-Cache host, activate Forge in the same
shell and require activation to succeed before invoking Cargo:

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate && cargo test --offline --locked --manifest-path client/tests/fixtures/pen-ink/Cargo.toml
```

For Windows execution, use an offline Windows host with WinRT available. From
the repository root in `cmd.exe`, pipe Node stdout directly into the probe's
binary stdin. The pipe must preserve LF and every byte. PowerShell text
pipelines can transform the stream.

```bat
set "CARGO_NET_OFFLINE=true"
node client\tests\fixtures\pen-vm\pressure-stream.mjs --synthetic-windows | cargo run --locked --manifest-path client/tests/fixtures/pen-ink/Cargo.toml -- --synthetic
```

Require exit status zero and the exact stdout marker
`RETE_INK_V1 contacts=64 released=1`. Record the Node checks, Cargo checks,
and Windows runtime result separately.

## Exact stdin and stroke

The probe accepts only `--synthetic` with bounded stdin. The only valid stream
is the ASCII header `rete-pen-v1\n` and 65 LF-terminated rows of six decimal
integers with single spaces. Contact row `i` for `0 <= i < 64` contains
`16 32`, then `i+1`, `i-32`, `32-i`, and `1`. The final row is
`16 32 0 31 -31 0` followed by LF and EOF. Differences, truncation, extra
bytes, and unknown arguments fail. The success receipt requires Windows.

The 64 InkPoint positions follow a small deterministic index path derived from
the fixed origin `(16, 32)` to avoid collapse of identical positions. Pressure
and tilt preserve the corresponding trace samples. The final row represents
release and is validated separately from the 64 contact InkPoints.

The probe uses only the in-process stroke API. Validation needs no OS input
injection, system events, external windows, external commands from the probe,
network access, personal data, or physical devices.

## PRD-829 and PRD-830 offline Windows probe kit

The offline kit packages the probe binary and its fixed trace for operators. It
is an unsigned offline test only. It does not touch user files, integrate with
applications, generate keys, download tools, change execution policy, use the
network, or require a physical pen. Checksums protect integrity and are not
proof of authenticity.

A finished bundle directory contains exactly four normal files and nothing
else:

- `rete-pen-ink.exe`, a PE32+ AMD64 binary of at most 32 MiB
- `trace.txt`, the `exactTrace(inspectWindowsStroke())` output in LF endings
  without a leading byte order mark
- `verify-package.ps1`
- `SHA256SUMS.txt`, ASCII lowercase hex digests, two spaces, then the file name
  with LF newlines including the final one, in the order `rete-pen-ink.exe`,
  `trace.txt`, `verify-package.ps1`

Use trusted, private local storage for the checkout, source, output and
extracted kit. Keep paths stable throughout verification. No links, junctions,
reparse points, remote mounts or automounts. On macOS and other POSIX hosts,
the operator must establish mount locality. Absolute syntax alone cannot
distinguish a mounted share. On Windows use canonical drive paths with
backslashes. UNC, device, drive-relative and alternate stream paths are
rejected. Both tools require a fixed, removable or RAM drive. The builder
uses the trusted host's SystemRoot and built-in Windows PowerShell with a
fixed command to query DriveInfo. Only drive letters go through stdin.

PowerShell loads the verifier before its path checks can run. Start only a
trusted local copy in a clean host environment. The checks cover local file
integrity, AMD64 PE32+ headers, 1 through 96 section records and in-file
raw data ranges. They cannot establish publisher identity, guarantee that
Windows can load the image, or replace signing and release approval.

### Build a bundle

From the repository root, pass absolute source and output paths:

```sh
node client/tests/fixtures/pen-ink/offline-bundle.mjs --exe /abs/path/rete-pen-ink.exe --out /abs/path/bundle
```

The module also exports `buildBundle(exe, out)`. It returns normally on
success and throws or rejects on failure, and it may be asynchronous. Source
and output paths must be absolute.

### Transfer and verify

Before opening or running anything from a transfer, verify the bundle archive
SHA-256 against a digest received by a trusted, separate channel. Confirm the
digest source out of band, then extract into a fresh directory.

Run `verify-package.ps1` with local PowerShell under the existing execution
policy. Do not relax the execution policy or disable security protections.
Without arguments it checks the package offline on any platform and does not
run the executable. Use the bundle's absolute path:

```powershell
pwsh -NoProfile -File C:\abs\path\bundle\verify-package.ps1
```

Require stdout `RETE_INK_PACKAGE_V1 verified=3` and exit status zero.

On Windows only, `-RunSynthetic` may execute the binary for the synthetic
stroke check:

```powershell
pwsh -NoProfile -File C:\abs\path\bundle\verify-package.ps1 -RunSynthetic
```

Require the exact one-line marker `RETE_INK_V1 contacts=64 released=1` and exit
status zero. This is a local synthetic test and does not record real Windows or
physical pen evidence.
