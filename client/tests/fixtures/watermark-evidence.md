# Offline synthetic watermark evidence

Run from the Rete checkout root with DEV-Cache mounted, cached Cargo dependencies,
Python 3, and ffmpeg with FFV1 and Matroska support. Local Tesseract with English
data is used when it can read the bitmap. Each run needs a fresh temporary directory.

```bash
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit $?
  set -o pipefail || exit $?
  RETE_WATERMARK_EVIDENCE_DIR="$(mktemp -d /tmp/rete-watermark-evidence.XXXXXXXX)" || exit $?
  export RETE_WATERMARK_EVIDENCE_DIR
  printf '%s\n' "$RETE_WATERMARK_EVIDENCE_DIR"

  require_one_pass() {
    awk '/^test result:/ { summaries++ }
         /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured;/ { passes++ }
         END { exit !(summaries == 1 && passes == 1) }' "$1" || {
      printf 'Expected exactly one passing test in %s\n' "$1" >&2
      return 1
    }
  }

  cargo test --offline --locked --manifest-path client/src-tauri/Cargo.toml --lib \
    --features session-watermark-preview \
    host::session_watermark::evidence_tests::export_watermark_evidence \
    -- --ignored --exact 2>&1 | tee "$RETE_WATERMARK_EVIDENCE_DIR/export.log" || exit $?
  require_one_pass "$RETE_WATERMARK_EVIDENCE_DIR/export.log" || exit $?
  python3 client/tests/browser/check_watermark_evidence.py || exit $?
  cargo test --offline --locked --manifest-path client/src-tauri/Cargo.toml --lib \
    --features session-watermark-preview \
    host::session_watermark::evidence_tests::lookup_watermark_evidence \
    -- --ignored --exact 2>&1 | tee "$RETE_WATERMARK_EVIDENCE_DIR/lookup.log" || exit $?
  require_one_pass "$RETE_WATERMARK_EVIDENCE_DIR/lookup.log" || exit $?
)
```

Expect one passing test per Cargo command. The export writes three 270 by 88
BGRA frames from Rust's `prepare_samples`. Python saves `recording.mkv`,
decodes it with ffmpeg, and checks that the lossless round trip preserved the
recording pixels. It reads the screen, decoded video, and recognition pixels
independently. The numeric bitmap decoder uses glyph shapes and agreement among
repeated tiles. When Tesseract fails or disagrees with those pixels, the harness
reports the bitmap fallback for that source. Blank and partially obscured input
must both fail recognition before `decoded.txt` is written.

The final Rust test passes the three decoded numbers to the existing `lookup`.
Each must resolve to the approved synthetic session and be refused for a wrong
organization, a same-organization collision, an unauthorized verifier, and an
empty ledger. Keep or discard the printed directory after reviewing the outputs.

This covers a one-frame lossless local file and a synthetic numeric bitmap.
Live capture, OS capture protection, production recording, lossy codecs, and
general OCR remain outside this fixture's coverage.

## Preview access and build boundary

The FFV1 export uses an explicit synthetic entitlement bound to the fixture
organization and session, a supported fixture source, and declared host and
viewer support. The focused Rust tests exercise both preview entry points and
assert that unsupported or unknown inputs withhold all samples under required
policy.

```bash
(
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit $?
  cargo test --offline --locked --manifest-path client/src-tauri/Cargo.toml --lib \
    --features session-watermark-preview host::session_watermark::
)
(
  cd client || exit $?
  node --test tests/session-watermark.test.ts tests/watermark-status.test.ts tests/watermark-entry-build.test.ts
)
python3 client/tests/browser/check_watermark_status.py
```

The Vite test builds the isolated entry in memory with the flag unset, false
values, and `VITE_RETE_SESSION_WATERMARK_PREVIEW=1`. It checks the emitted
imports, module sources, status text, and inline CSS. The Chrome fixture
loads the same opted-in entry in an offline synthetic page. The Rust feature
remains default-off. The two ignored FFV1 evidence tests run via the procedure
above.
