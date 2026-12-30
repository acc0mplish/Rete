# PRD-658 local incident drill

Run from the repository root with Node.js 26.x.

```sh
node --test integration/management/incident-wall-clock.test.mjs
RETE_INCIDENT_WALL_CLOCK=1 node --test integration/management/incident-wall-clock.test.mjs
```

The first command runs the short recovery DTO check and skips the elapsed-time
drill. The second also runs the drill. Allow roughly 80 seconds on a healthy
local machine. The drill has one 300-second budget including setup, with a
five-second allowance for test teardown. It uses a disposable SQLite workflow,
an in-process grant, and ephemeral ports on IPv4 loopback. It reads no service
configuration and accepts no endpoint argument. The monitor and webhook
receivers close and the temporary database is removed during teardown.

The existing monitor probes its local management health endpoint and its own
SQLite handle. The drill switches the health endpoint to HTTP 503, disconnects
the monitor database, and stops renewing worker, collector, and relay heartbeats
separately after confirming a healthy baseline. Heartbeats expire naturally.
Workflow sampling and dispatch use actual UTC time. The test takes monotonic
timestamps before each injected outage or heartbeat withdrawal, when sampling
returns the detected incident, and when each receiver reads a complete request.

The API and worker primary receivers return HTTP 503. The database, collector,
and relay primary requests receive HTTP 204 without operator acknowledgement.
Every source must reach its primary and fallback receiver within 300 seconds of
its own outage. The test matches receipts and HTTP outcomes to committed attempt
history. Diagnostics report source, detection latency, arrival latency, HTTP
status, and matching attempt history on each completed source.

The short check covers the three recovery kinds, UTC integer milliseconds, the
authorized DTO shape, unchanged existing fields, and omission on open and
legacy rows. It reads the resolved rows again after reopening SQLite and checks
that an ungranted read is rejected. This drill exercises synthetic local
detection and delivery. Production routing, deployment, and service behavior
require separate evidence.
