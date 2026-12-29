# PRD-601 synthetic peripheral stream fixture

Run from the lane root with Node.js 24+ and Python Playwright with installed
Google Chrome. These commands use local assets and do not invoke Cargo.

```sh
node --test client/tests/peripheral-stream.test.ts client/tests/peripheral-consent.test.ts client/tests/peripheral-occupancy.test.ts client/tests/peripheral-mutation.test.ts
( source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 client/tests/browser/check_peripheral_stream.py )
```

The Chrome harness strips types into memory and serves an explicit asset list
using Playwright routes. Chrome uses an offline context with service workers
blocked, an external module under a same-origin script CSP, no outbound
connections, and camera, microphone, display capture and USB denied.

The channel pulls generated samples through a FIFO that holds at most four
samples. Canvas produces 2 x 2 RGBA8 pixels. PCM is signed 16-bit little-endian,
mono, sampled at 8 kHz in 160-sample blocks. No input device or playback is used.
Audit exposes cumulative counts for queued, delivered and discarded samples,
plus detached state.

Reads and writes check the exact consent-owned lease even before the asynchronous
detach notification runs. Stop drops queued samples and releases that exact
lease synchronously. Other detach paths clear the queue at the next microtask,
or earlier on the next read or write. Expiry is observed by lease access or the
existing explicit expiry sweep. Bytes already returned belong to the caller.

The fixture covers admission, concurrent occupancy, missing driver, replacement,
revocation, expiry, session release, stop, pending capacity and audit shape.
It exercises the local library channel directly in Chrome.
