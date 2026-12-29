# PRD-599 synthetic AV1 High delivery

The Linux-only ignored Rust test uses the host's normal memory-frame encoder
constructor twice, with hardware and GPU disabled. It requires the High request
to produce libaom AV1 High and the SDR request to produce OpenH264. Both produce
independent keyframes from a 254×130 BGRA card with red and blue one-pixel lines,
a green glyph, a dark patch, and a white background.

Run from the repository root on a Linux host with the prescribed DEV-Cache
activation path available. Cargo dependencies and the desktop host build
prerequisites must already be available offline. The decoder command requires
local ffprobe, FFmpeg with libdav1d and software H.264 decoding, Node with native
TypeScript stripping, and the client's existing dependencies. Use a fresh
output directory each run.

```bash
set -euo pipefail
source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
umask 077
RETE_AV1_HIGH_FIXTURE_DIR="$(mktemp -d "$(pwd -P)/.rete-av1-high.XXXXXXXX")"
export RETE_AV1_HIGH_FIXTURE_DIR
export VITE_RETE_COLOR_MODE=1 VITE_RETE_COLOR_MODE_POLICY=allow VITE_RETE_AV1_HIGH_SYNTHETIC=1

cargo test --offline --locked --manifest-path client/src-tauri/Cargo.toml \
  --no-default-features --features profile-full --lib \
  host::encoder::av1_high::fixture::export_native_av1_high_delivery \
  -- --exact --ignored 2>&1 | tee "$RETE_AV1_HIGH_FIXTURE_DIR.log"
grep -F 'test result: ok. 1 passed; 0 failed;' "$RETE_AV1_HIGH_FIXTURE_DIR.log"
python3 client/tests/browser/check_av1_high_delivery.py

node --test --test-reporter=tap client/tests/av1-high-delivery.test.ts \
  | tee "$RETE_AV1_HIGH_FIXTURE_DIR.node.log"
grep -Fx '# tests 1' "$RETE_AV1_HIGH_FIXTURE_DIR.node.log"
```

The decoder checks the 14-step selection trace, including unsupported endpoints,
support loss, congestion, stale responses, encoder downgrade and policy
revocation. It decodes one native frame of each selected codec and checks
dimensions and luma for both, 4:2:0 for SDR, and High profile, limited-range
BT.709, 4:4:4 and stroke chroma isolation for AV1 High. Each transition reuses the
corresponding independent fixture frame. No transport or browser decoder runs.
The test also leaves real capture, GPU, Windows execution and live authorization
out of scope.
