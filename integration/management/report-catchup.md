# Report catch-up after an outage (#72 / PRD-513 and PRD-539)

Opt-in local verification using the synthetic 1,200-device set from
`tests/report-throughput-fixture.mjs`, a fresh temporary SQLite registry, and the
existing `createRegistry` APIs. No HTTP, notifications, live users, or real data.

## Commands

Short deterministic smoke (default):

```sh
node integration/management/tests/report-catchup.mjs
```

Real wall-clock replay of a prebuilt backlog:

```sh
node integration/management/tests/report-catchup.mjs --full
```

Real outage and recovery (30-minute minimum outage, then up to 10 minutes for recovery):

```sh
node integration/management/tests/report-catchup.mjs --outage-full
```

Short smoke and durable queue regressions:

```sh
node --test integration/management/tests/report-catchup.test.mjs integration/management/tests/report-catchup-resume.test.mjs
```

Successful CLI runs print one JSON object. Choose at most one flag.

## What is replayed

- 1,200 synthetic devices start with zero accepted reports (`reportReadiness`
  is `initial` and `hasReport` is false). No initial successful claim or first
  receipt is seeded.
- Smoke and `--full` hold the backlog in memory and replay it through
  `registry.report` and `registry.deviceAudit`. The backlog is not inserted
  into the registry before recovery starts.
- Each device has contiguous report sequences at generation 1 and a chained
  audit record with a previous/current SHA-256 hash.
- Every work item carries a task identifier. The local ledger checks the task
  identifier, sequence, generation, fingerprint binding, and body hash before
  calling the registry.
- Audit batches are replayed with the registry's exact `first`, `next`, and
  `head` checkpoint checks.

## Smoke vs full

| Property | Smoke | Full |
| --- | --- | --- |
| Backlog per device | 1 | 30 (modeled 30 minute outage) |
| Backlog reports / audits | 1,200 / 1,200 | 36,000 / 36,000 |
| Normal report target | 20/s | 20/s |
| Backlog replay rate | 200 reports/s and 200 audits/s | same |
| Time source | virtual simulated clock | real monotonic wall clock |
| Recovery budget | 10 minutes | 10 minutes real elapsed |

The smoke profile is scaled for quick deterministic checks. Its
`simulated: true` and `realWallClock: false` fields distinguish it from the
full run. Full waits with real timers, reports `realWallClock: true`, and its
`recovery.elapsedMs` is the actual elapsed duration. Both profiles run the
normal-report stream alongside backlog replay and stop normal reports when
both backlogs are empty.

## Durable outage profile

`--outage-full` closes the fixture registry and schedules one paired report and
audit row every 50 ms using a monotonic clock. The queue file is separate from
the registry database. The writer syncs and closes it, and the registry stays
closed for at least 1,800,000 ms. The queue reopens read-only. Its exact 36,000
row pairs and every row's bytes are checked against the original ordered
SHA-256 manifest before replay inputs are rehydrated. Count, framing, and digest
errors abort before the registry reopens.

The fixture reopens the original registry database using its original synthetic
configuration. Recovery includes queue validation, registry reopen, replay at
200 reports/s and 200 audit records/s, and final checks within 600,000 ms.
Additional normal reports are scheduled at 20/s once a device has cleared its
report backlog. Final checks include every operation receipt and a full audit
duplicate replay for each device to validate the stored chain and checkpoint.
`outage` reports actual elapsed time, the scheduled rate for each stream, and
verified input counts. It contains no queue payloads or bindings.

## Measured fields

- `pending.initial` and `pending.final`: exact report and audit counts still
  waiting for accepted replay. Final counts must both be zero.
- `replays`: actual accepted backlog reports, new normal reports, total report
  calls, replayed audit records, and audit batch calls.
- `receipts`: expected and verified work receipts, plus expected and verified
  first receipts read back from every device detail. First receipts must be
  generation-matched and sequence 1.
- `audit`: expected, verified, and pending audit record counts plus the final
  duplicate replay probe.
- `normal`: target rate and achieved accepted normal reports per second.
- `recovery`: elapsed time, deadline, and whether the backlog cleared within
  10 minutes.
- `rejections`: probes that must fail before state changes, including duplicate
  task, sequence gap, generation mismatch, body hash mismatch, duplicate report
  sequence, audit gap, audit hash conflict, and wrong registration generation.

## Isolation

Each run creates a new `rete-report-catchup-*` temporary directory and removes
it after closing the registry. The existing fixture is used only to derive the
1,200 synthetic devices and members; its own temporary registry is closed
before the catch-up registry is created. The catch-up registry enables
`syntheticDeviceAudits` so device audit records are actually stored and
verified. No git writes or shared paths are used.
