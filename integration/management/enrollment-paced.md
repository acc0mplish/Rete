# Paced managed enrollment

Run from the repository root with Node.js 26.

```sh
node --test integration/management/tests/enrollment-paced.test.mjs
node integration/management/tests/enrollment-paced.mjs --full
```

The default tests cover cadence and receipt guards without waiting. The
opt-in CLI uses the real clock, managed enrollment and in-process routes.
It signs 100 distinct synthetic device packages, with a fresh proof and a
10-minute code issued immediately before each check. Checks share one limiter
and one synthetic egress address. A 12.3-second minimum spacing after the
previous route finishes gives 1.5 seconds of margin over five intervals.
The final replay uses the same budget and must be rejected.

The first 100 attempts must remain pending until the separate test-only
approved registration fixture is configured. It supplies 95 current
installations and one previous generation. The five pending devices are then
configured with current installations and reconciled without another check.
The runner verifies first reports through both the registry and a read-only
SQLite connection, within the actual reconciliation call and the 30-minute
deadline. It exits after verification, typically in 20–21 minutes.

Success prints one JSON line with elapsed milliseconds, receipt and check
counts, and peak attempts in a rolling minute. Failure exits nonzero with
fixed output. Temporary SQLite directories are private and cleaned up on
normal exit or handled failure. Packages, signing keys and plaintext codes
stay in memory. Registration is synthetic fixture configuration. Real MDM,
GPO, network egress and deployment are outside this verification.
