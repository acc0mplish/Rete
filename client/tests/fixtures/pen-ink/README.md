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
