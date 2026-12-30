# PRD-647 local codec encoder probe

Run from the repository root with Node 22.18+ and the existing client
dependencies installed. The default run uses fixed synthetic observations and
skips both local probes.

```sh
RETE_CODEC_FFMPEG_PROBE=0 RETE_CODEC_ENCODER_PROBE=0 node --test client/tests/codec-encoder-probe.test.ts
```

On macOS with Swift and the macOS SDK already configured, opt in to the local
encoder check and client comparison in one command.

```sh
RETE_CODEC_ENCODER_PROBE=1 node --test client/tests/codec-encoder-probe.test.ts
```

For direct aggregate inspection on macOS, run the probe by itself.

```sh
/usr/bin/swift client/tests/fixtures/codec-selection-probe.swift
```

The probe encodes three 320×240 solid BGRA frames per session. It requires
nonempty H.264 or HEVC samples with matching dimensions and a complete set of
unique input timestamps. After draining, it reads the VideoToolbox
`kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder` CFBoolean.
Hardware-required must report true. Hardware-disabled explicitly sets
`EnableHardwareAcceleratedVideoEncoder=false` and accepts a direct false.

If the acceleration property returns `kVTPropertyNotSupportedErr` with no
value on a disabled session, the probe checks its exact nonempty `EncoderID`
against a unique record for that codec in `VTCopyVideoEncoderList`. The record's
explicit CFBoolean false for `IsHardwareAccelerated` supplies list evidence
only if the selected ID differs from the observed hardware ID. With that same
ID match and distinction but no list flag, acceleration remains unknown.
Missing IDs, duplicate or unmatched records, wrong types, contradictory
values and query errors fail explicitly. No retry substitutes a requested ID
for an observed ID.

The `rete-codec-probe-v3` header precedes four newline-terminated rows.
Modes are hardware-required then hardware-disabled, each h264 then h265.
Direct evidence uses `<mode> <codec> ok property <true|false> 3`.
Disabled rows also allow `ok list-property false 3` or
`unknown selected-id 3` after the codec. Failures use `unavailable <stage>`.
Unknown or unavailable rows cause exit 2 and block the full comparison.
Four validated rows yield exit 0. IDs and sample bytes stay in memory.

## Independent software check

```sh
RETE_CODEC_FFMPEG_PROBE=1 node --test client/tests/codec-encoder-probe.test.ts
```

This opt-in check uses local ffmpeg on PATH with fixed libx264 and libx265
encoders. Each receives three generated zero-filled 320x240 YUV420p frames
via rawvideo stdin. Only pipes are used. No capture, media paths, URLs or
metadata inputs are accepted. Metadata copying is disabled and SEI removed.
The test checks exit status, Annex B parameter sets and three intra picture
starts per codec in memory. Missing ffmpeg skips this check. Missing encoders,
timeouts, invalid output and other execution failures fail it. Software
results cannot override unknown VideoToolbox observations.

The comparison uses successful observations as the fixture's scoped host
codec list and uses explicit synthetic controller decoder lists. It checks
the client's `codecUsable`, `bestCodec`, and `codecProfile` with supported
choices and controller or host fallback. Each simulated request is paired
with the corresponding pre-encoded codec. No live request was sent. The AV1 host result describes this
fixture list. It provides no AV1 encoder capability measurement. The probe
checks sample structure and payload presence. It leaves bitstream decoding,
live capability negotiation, and two-physical-device acceptance unverified.
