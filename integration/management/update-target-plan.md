# Synthetic per-target update cutoff

`openSyntheticUpdateCampaign(db)` in `registry/update-decision.mjs` runs
approval, recheck and cutoff. For a per-target cutoff, pass a sixth argument
with a synchronous `readTarget(request)` method. The request includes
`attemptId`, `checkedAt` and a single ID in `targets`. Return the same
attempt and time, one current target row with generation, boolean busy
status and signed artifact, and the current campaign authority in `live`.
The existing function input keeps its all-idle preflight contract.

After consuming the persisted cutoff fence, the cutoff checks the pinned
approval and artifact policy and reads each target immediately before
classifying its synthetic outcome. Every observation must match the
current attempt, check marker, expiry, live session and actor, campaign
approval, signed artifact, and generation. Missing or inconsistent
observations reject the cutoff and prevent retry. The reader supplies
evidence only. The implementation issues no install command or execution
credential.

The saved cutoff records each target as `idle`, `defer` or `reject` in
`targetDecisions`. A verified busy target with no execution report counts
as held in the original denominator. A report that claims execution for
a busy target is retained and invalidates the evidence. Held targets
block stage expansion. Valid failures on idle targets remain eligible
for the existing failure-only retry or PRD-643 recovery flow. Recovery
still requires its separate signed proof, fresh idle state and healthy
readback. A recovery report leaves the saved cutoff intact.

Run the synthetic suite from the repo root with Node 26.

```sh
node --test integration/management/update-*.test.mjs
```

The separate [PRD-643 package readback](update-recovery.md) command
requires the prepared nonroot Debian container with networking disabled.
