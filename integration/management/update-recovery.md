# Synthetic update recovery

Recovery reads the saved campaign cutoff. Only a failed target in a
retryable cutoff can get a handoff. The target must match the live campaign
binding and pass idle preflight for its current generation.

The existing preflight verifies the original approved update. A second
signature under the synthetic trust key binds the fixed recovery marker
bytes to the attempt, cutoff, target, generation, original compatibility
policy, installed version, direction and approval window. Rollback selects
version 1 from version 2 with explicit downgrade approval. Rollforward
selects fixed version 3 from version 1 or 2. The signed marker is the
synthetic package payload. The Docker fixture builds the Debian wrapper
locally from fixed metadata and that marker.

A durable SQLite row records each handoff before it is returned. A missing
package channel produces a manual handoff. Neither a handoff nor reopening
the journal establishes recovery. A subsequent trusted healthy report
must match the handoff and provide a newer observation of the expected
package version and marker. Reopening preserves the fence and any accepted
report. The caller supplies live synthetic preflight and report evidence.

From the repository root, use Node 26:

```sh
node --test integration/management/update-recovery.test.mjs integration/management/update-recovery-restart.test.mjs integration/management/update-signed-preflight.test.mjs integration/management/update-execution.test.mjs integration/management/update-execution-restart.test.mjs
```

Inside a prepared Debian Docker container with Node 26 and dpkg tools,
run as nonroot with `--network=none`:

```sh
RETE_RUN_LOCAL_PACKAGE_FIXTURE=1 node --test integration/management/update-recovery-package.test.mjs
```

The Docker test uses the existing package sandbox guard. Each simulated
device has a private installation root, package database and log.
Readback checks the installed status and version through dpkg-query and
compares the marker bytes in that root. The only installable archives
are the three fixed packages constructed inside the fixture.
