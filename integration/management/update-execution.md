# PRD-613 synthetic update preflight

Approval pins roster package policy for the exact attempt and target generations.
The existing authority recheck issues a process-local grant. At cutoff the
registry consumes that grant and compares current live authority and roster
against approval again. The sixth cutoff argument is an in-process observation
for the same attempt and cutoff time. It must contain exactly one row per
approved target, with the matching generation, explicit idle state, and an
exact trusted verification result. Retry evidence covers only approved failed
targets and identifies the retry attempt. These fixture inputs are local
arguments with no HTTP or wire mapping.

Artifact verification is supplied by the trusted caller. The registry compares
the verifier's successful result, signature reference, checksum, product,
brand, channel, platform, architecture, profile, version, and build with the
pinned synthetic policy. It performs no signing, hashing, or package execution.

Missing or mismatched evidence records rejection and a terminal stop with no
retry or stage expansion. The durable cutoff fence prevents a failed write or
process interruption from restoring a consumed grant. A reopened campaign
requires a fresh authority recheck before its first cutoff. Legacy approvals
without an artifact pin stop. All results remain synthetic. There is no
distribution, installation, reboot, or file execution.

Run synthetic coverage with:

```sh
node --test integration/management/update-artifact.test.mjs integration/management/update-execution.test.mjs integration/management/update-execution-restart.test.mjs
```
