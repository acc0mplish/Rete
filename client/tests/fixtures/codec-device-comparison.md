# PRD-671 codec device comparison

Run from the repository root with Node 22.18+, the existing client
dependencies. The synthetic comparison tests use only text fixtures. The comparison test also runs via the client npm test
glob (tests/*.test.ts).

```sh
RETE_CODEC_ENCODER_PROBE=0 RETE_CODEC_FFMPEG_PROBE=0 node --test client/tests/codec-device-comparison.test.ts client/tests/codec-encoder-probe.test.ts
```

For hardware evidence, use a physical Mac with the Swift SDK and an
existing Colima Linux VM.
The VM must have Python 3, systemd-detect-virt, and FFmpeg with libx264,
libx265 and native H.264/HEVC decoders in /usr/bin or /bin. Use a headless VM
with no GPU, V4L, /dev/dri or host device passthrough. Confirm that the guest
uses its own boot disks and has no host mounts supplying device nodes.
The command expects the default Colima profile and requires no network.

Run this block in Bash. Producer exits are checked before piping. Exit 2
allows structured probe failures through for diagnosis. Empty output,
including a failed Linux guest check, stops the comparison.

```bash
(
  set -eu
  mac_status=0
  mac=$(/usr/bin/swift client/tests/fixtures/codec-selection-probe.swift) || mac_status=$?
  case "$mac_status" in 0|2) ;; *) exit "$mac_status" ;; esac
  [ -n "$mac" ]
  linux_status=0
  linux=$(colima ssh -- env RETE_CODEC_COLIMA_GUEST=1 python3 - < client/tests/fixtures/codec-linux-vm.py) || linux_status=$?
  case "$linux_status" in 0|2) ;; *) exit "$linux_status" ;; esac
  [ -n "$linux" ]
  printf '%s\n%s\n' "$mac" "$linux" |
    RETE_CODEC_DEVICE_COMPARISON=1 node client/tests/fixtures/codec-device-comparison.ts
)
```

The comparator reads at most 1 KiB of checked, versioned aggregates via
stdin and takes zero arguments. Swift verifies three 320x240 samples per
codec and VideoToolbox's actual acceleration property. Only hardware-required
rows contribute Mac capability evidence. Hardware-disabled rows are parsed
for protocol validity. Their unknown or unavailable observations are outside
the comparison.

The Linux generator encodes three fixed 320x240 YUV420p frames per codec through
pipes. It checks FFmpeg's encoder mapping, uses ffprobe to identify and inspect
three decoded frames, and runs a separate FFmpeg decode with hardware
acceleration disabled. It checks the native decoder mapping and decoded byte
count. Its aggregate contains the VM marker and one row per codec. Logs,
metadata and media bytes stay out of the aggregate.

For the Docker route, substitute the Linux producer with the following command.
Use an already provisioned Ubuntu 24.04 image with the required tools, pinned
locally by image ID. Set CODEC_IMAGE to that ID. The active Docker daemon must
belong to the operator-verified Apple Colima Linux arm64 VM.

```bash
linux=$(docker run --rm -i --pull=never --network=none --user 65534:65534 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --env RETE_CODEC_COLIMA_GUEST=1 --entrypoint /usr/bin/python3 "$CODEC_IMAGE" - \
  < client/tests/fixtures/codec-linux-vm.py) || linux_status=$?
```

The VM-only route requires matching default and explicit --vm detections of
apple, kvm or qemu. The Docker route requires default detection of docker
and explicit --vm detection of apple, plus Linux aarch64 and nonroot IDs.
It checks for a loopback-only network, standard namespace mounts and
allowlisted character devices, and rejects additional mounts and device nodes.
The versioned aggregate retains the VM-only marker and adds a distinct
docker marker with the required isolation evidence. Both routes check the visible /dev namespace against ordinary
guest device nodes. The operator's Colima
attestation covers guest identity and lack of passthrough, including the
provenance of otherwise ordinary disk nodes. A VM detection result alone
cannot establish those properties. The setup has one physical Mac and one
separate Linux guest. It provides no evidence from a second physical device.

The production selector and compatibility diagnostic run independently for
each observed capability list with synthetic controller decoders. The
reported encoder is the matching observed codec for the simulated request.
Unsupported refers to the scoped controller or host list, including the
unmeasured AV1 scenario. Linux software-only means the guest checks and both
software encodes and decodes succeeded. Mac hardware unavailable means a required hardware
probe failed. A Linux encode, inspection or decode failure also stops the
comparison. Unknown acceleration does not establish a path. No live negotiation or on-wire selection is measured. The Swift probe
checks sample codec, dimensions and timestamps without independently
decoding the macOS payload.
