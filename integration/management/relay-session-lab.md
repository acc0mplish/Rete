# Restricted-network session lab (PRD-731 to PRD-736, PRD-775 to PRD-778)

Local synthetic evidence only, from an already-isolated Linux loopback guest. Not production support,
real-device, user-screen, OS-input, clipboard, or product-performance evidence.

## Experiment scope

- PRD-731: real VideoHeader, video channel, and controller input channel run with fresh synthetic
  IDs per connection and fixed synthetic input.
- PRD-732: TLS 1.3 localhost:443 with fixed test certificate trust; host and controller use separate
  TLS connections through a fixed relay. Guest has loopback only and UDP blocked. Relay forwards only
  fixed count, size, and order and never parses encrypted content; no external addresses/tunneling.
- PRD-733: separate isolated execution on the same image with loopback UDP available. QUIC host,
  controller, and relay paths carry the same H.264 samples and approved synthetic selection using the
  existing signal format and certificate pin verification. Compare bytes, round-trip time, and
  reconnect count per generation and sample.
- PRD-734: four ordered connections (initial plus three reconnects) for generations 1..4, fresh
  synthetic IDs, both 64x64 and 256x256 screens, separate connect and round-trip timings. Ignored by
  default; runs only after opt-in and isolation preflight. Record only after frames pass; logs omit
  secrets, raw packets, and private screens.
- PRD-735: eight synthetic YUV screens with one bright quadrant per generation, encoded by local
  ffmpeg as single-IDR H.264; independent decode checks all pixels and coordinates. Fixed fixtures in
  a private temp folder only; no external files, addresses, or capture devices.
- PRD-736: compare only with matching corpus, generations, counts, order, and measured bytes; reject
  bad fields, extra keys, wrong roles/order or UDP mode, unverified isolation, and byte mismatches.
- PRD-775 to PRD-778: admit the carrier before sending the three opaque Rete Known handshake packets.
  The controller sends init, the host sends reply, and the controller sends sealed Confirm. Then
  send two video/input rounds. The fixed stream uses handshake indices 0..2, video/input indices
  3..6, and EOF at 7. Each packet is 1..32768 bytes. Measure transport setup, session approval,
  and delivery separately. Report V2 records handshake time and lengths only.

## TLS pair admission and records (PRD-858 to PRD-863)

The Linux fixture uses TLS 1.3 with ALPN `rete-restricted-session/2` and
pins the test relay and each endpoint certificate as before. After TLS,
the host and controller send a 12-byte offer. The relay validates both
before sending the first acknowledgement. Both clients check their replies
before the Known handshake starts. A failed second write can leave one peer
with an acknowledgement, which alone never authorizes a session.

Each offer contains `RT`, version 2, type 1, generation 1–4, role 1 (host)
or 2 (controller), the exact two-byte feature set 7 and a four-byte
packet bound 32768. Acknowledgements use type 2. Integers use network byte
order. Unsupported versions, missing or unknown features, changed bounds,
stale generations and role substitutions fail the run.

Each subsequent record contains an eight-byte header with version,
generation, source role, kind, step, zero and a two-byte length. Steps
0–2 carry Known packets, 3 and 5 carry video, 4 and 6 carry input.
Receiver and relay check the full header before reading the opaque
payload. The payload must contain between 1 and 32768 bytes inclusive.
The report schema is independent of the TLS record version. The fixture
keeps the existing fixed packet schedule and has no production listener
or configurable forwarding destination.

## Prerequisites (already-isolated guest prepared by operator)

- Linux guest with only IPv4 loopback, no other interfaces or routes. Commands are unprivileged and
  never create namespaces or change routes, DNS, firewall, or system networking.
- Separate isolated executions on the same image: TLS with UDP blocked and loopback TCP 443 usable;
  QUIC with loopback UDP available.
- Installed: Rust 1.100.1 with default `client` feature and prepared offline locked cache
  (DEV-Cache/Forge), Node.js 26.x, ffmpeg with libx264 and independent decode. Run from repo root;
  no network installs.
- Use a canonical private 0700 work folder owned by the effective user. No clipboard, OS input,
  display capture, or real devices.

## Fixed synthetic corpus (PRD-735)

Generator takes one new canonical absolute directory under a private 0700 parent, uses local ffmpeg
only and prints the index SHA-256. Set the parent path to a fresh private folder.

```sh
corpus_hash=$(node integration/management/tests/relay-session/generate.mjs "$lab_root/corpus")
```

Folder has exactly `g1-64.h264`, `g1-256.h264`, `g2-64.h264`, `g2-256.h264`, `g3-64.h264`,
`g3-256.h264`, `g4-64.h264`, `g4-256.h264`, and `index.json` (folder 0700, files 0600). Index is
`{schemaVersion:1,frames:[{generation,side,sha256,bytes}]}` ordered by generation then size 64,256,
with generation 1..4, side 64|256, 64-lowercase-hex sha256, and bytes 1..30000. Env
`RETE_SESSION_CORPUS` is the canonical folder and `RETE_SESSION_CORPUS_SHA256` its index hash; both reports must carry the same corpusSha256.

## Commands (offline, from repository root)

Compile check (requires DEV-Cache):

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  cargo test --offline --locked -p rete-link --test restricted_session --no-run
```

TLS guest (loopback only, UDP blocked):

```sh
(
  set -eu
  set -o pipefail
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
  umask 077
  lab_root=$(mktemp -d "$(pwd -P)/rete-session-lab.XXXXXXXX")
  corpus="$lab_root/corpus"
  corpus_hash=$(node integration/management/tests/relay-session/generate.mjs "$corpus")
  RETE_SESSION_LAB=tls443 RETE_SESSION_CORPUS="$corpus" \
  RETE_SESSION_CORPUS_SHA256="$corpus_hash" \
  cargo test --offline --locked -p rete-link --test restricted_session \
    -- --ignored --exact restricted_tls443 --nocapture |
    sed -n 's/^.*RETE_SESSION_LAB_REPORT //p' > "$lab_root/tls443.json"
  test -s "$lab_root/tls443.json"
)
```

QUIC guest (separate execution, loopback UDP available): run the same block with `RETE_SESSION_LAB=quic`,
`restricted_quic`, and `quic.json`. Each test runs preflight (Linux, loopback isolation, matching
opt-in, corpus path/hash, expected UDP mode); without matching opt-in or passing isolation it is
blocked. On success stdout has exactly one `RETE_SESSION_LAB_REPORT ` line then JSON; state,
admission, order, or byte failures fail the test. Output has no raw packets, secrets, or private
paths. Each connection carries exactly init, reply, sealed Confirm, video, input, video, input
then closes. The relay treats payloads as opaque.

## Staged evidence and summary

Keep one private 0700 folder with 0600 files: `tls443.json` (carrier `tls443`, udp `blocked`),
`quic.json` (carrier `quic`, udp `available`), and `summary.json`. Report keys are exactly `carrier`,
`schemaVersion` 2, `onlyLoopback` true, `udp`, `corpusSha256`, and `generations`. Each of the four
ordered entries has exactly `generation` (1..4), `connectUs`, `handshakeUs`, `handshakeBytes`
(three lengths in init, reply, Confirm order), and `rounds` (side 64 then 256). Each round has
exactly `side`, `screenBytes`, `inputBytes`, and `elapsedUs`. Time fields are safe integers in
1..120000000 microseconds. Byte counts are integers in 1..32768. The corpus hash is 64 lowercase hex.
Report V1, including mixed V1/V2 pairs, is rejected. The corpus index uses schema version 1.

`summarize.mjs` exports synchronous `summarize(quicReport,tlsReport)` returning exactly
`{corpusSha256,quic:{...},tls443:{...}}`; each carrier has `connections:4`, `reconnects:3`,
`roundTrips:8`, `screenBytes`, `inputBytes`, `meanConnectMs`, `meanHandshakeMs`, `handshakeBytes`,
`meanRoundTripMs`, and `goodputMBps`. Mean times use `sum(connectUs)/4000`, `sum(handshakeUs)/4000`,
and `sum(elapsedUs)/8000` respectively. The aggregate `handshakeBytes` sums all 12 packet lengths
per carrier. Lengths may vary by generation and carrier. Round goodput uses only
`(sum(screenBytes)+sum(inputBytes))/sum(elapsedUs)` in decimal MB/s. Bad fields, extra
keys, wrong types/bounds, duplicate/unsorted generations, wrong roles/order or UDP mode, unverified
isolation, corpus mismatch, or differing sample screenBytes/inputBytes throw `Error` without raw
reports, paths, or secrets.

The CLI takes canonical absolute report paths in QUIC then TLS order. Each report must be a
regular 0600 file with one link, 1 through 65536 bytes, in a real 0700 immediate parent.
The effective user must own both reports, their parents, the corpus directory and its files.
Keep these paths and contents stable during validation. Resolve temporary directory aliases
before constructing paths (macOS `/tmp` is a symlink).

For this example set `evidence` to the staged folder containing both reports and the original
`corpus` subdirectory. Keep the reports and summary outside the exact nine-file corpus.
Set `corpus_hash` to the previously recorded generator output. Both environment variables
below are required. The CLI checks the index digest, frame hashes, 52 bytes of screen framing
overhead and a 46-byte input frame per sample. These checks cover local synthetic data only.

```sh
umask 077
evidence=$(realpath "${evidence:?}") || exit 1
export RETE_SESSION_CORPUS="$evidence/corpus"
export RETE_SESSION_CORPUS_SHA256="$corpus_hash"
node integration/management/tests/relay-session/summarize.mjs \
  "$evidence/quic.json" "$evidence/tls443.json" > "$evidence/summary.json"
```

## Measurement limits

- `connectUs` measures carrier setup (localhost TLS 443 or loopback QUIC). `handshakeUs` measures
  session setup around `Session::new`, including the three handshake packets carried after admission.
  `elapsedUs` measures one delivery round trip after Confirm, including sealing/opening, relay
  forwarding, and verification on the same guest.
- Four connections (initial plus three reconnects), eight round trips, two sizes, and fixed ordered
  generation/sample fixtures only; both carriers carry identical payloads and one fixed coordinate.
  Arbitrary hosts, routing, or general-purpose tunnels are out of scope.
- Loopback removes real loss, NAT, MTU discovery, separate-machine scheduling, and production relay
  load. Results are fixture evidence only, not production support or real-time product performance.
  No user clipboard, input, or real company credentials are used; product behavior is unchanged.
