# PRD-524 report recovery window

Local companion to PRD-513. Uses synthetic device identities, an in-process
registry and two temporary SQLite databases. Requires Node with `node:sqlite`
and Node test mock timers. No HTTP, live data, notifications or device commands.

From the repository root, activate DEV-Cache in the same shell before running
the desired check. The commands stop if activation fails.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  node integration/management/tests/report-recovery-window.mjs
```

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  node --test integration/management/tests/report-recovery-window.test.mjs
```

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  node integration/management/tests/report-recovery-window.mjs --full
```

Smoke advances a mocked registry date and uses a virtual report schedule. Its
JSON marks real outage and recovery times and deadline verdict as null. Full
keeps pending work on disk with both SQLite handles closed for at least 30
minutes, measured by wall and monotonic clocks. It reopens both files and
checks queue count, order, identities and payload hashes before draining.

The two held rows carry original registry watch UUIDs, positive lease attempt
numbers and device generations. One lease was claimed and one was marked
started in the registry. After expiry, reconciliation must yield expired
watches with null receipt sequences, and attempts in `expired` and `checking`
respectively. `checking` represents unconfirmed receipt. Late ordinary reports
on those devices must leave the expired watches unchanged. A fresh watch
during drain proves the distinct `received` path. Each watch must have exactly
two matching registry audit events. Ordinary report sequence numbers and
audit queue keys are separate from registry work IDs.

Full submits one ordinary report per 50 ms slot while draining one queued
item every fifth slot. The JSON reports accepted ordinary reports, achieved
rate, gap bounds and worst dispatch lateness. Each report must start within
40 ms of its slot deadline. Full checks the 10-minute recovery budget starting
before reopen. Audit checks cover a rejected sequence gap, accepted batches,
idempotent duplicates, the final sequence and the final chain hash. The queue
must be empty after recovery. A failed assertion exits nonzero.
