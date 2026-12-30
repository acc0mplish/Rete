# Local incident health monitoring

Pass an owned `createLocalIncidentMonitor({ organization, site })` instance to
`createIncidentWorkflow` as `monitor`. Use the workflow's private SQLite ledger and
a current admin grant for that organization and site. The monitor owns a
separate in-memory SQLite connection and an ephemeral IPv4 loopback HTTP health
server. Health comes from a real query, the complete HTTP response, and explicit
worker, collector, and relay fixture heartbeats. Each instance has fixed scope
and requires no endpoint configuration.

Call `await workflow.sample(ref)` before `await workflow.tick(ref)`. The workflow
rechecks actor, login, organization, and site after the probes return. Accepted
samples atomically update source health and open an incident for each newly
observed failure. The sample result reports source health and the incident ID
when present. Collection loss yields unknown health across the scope. Missing
or exclusively future-dated current-generation heartbeats are unknown.
Collection discards future timestamps before selecting the newest valid
heartbeat in a batch. A future-only batch breaks recovery and retains only
the previous accepted timestamp as a replay fence until a newer valid beat.
Reports
from other generations are ignored before storage. Changing generation clears
heartbeat history. A version change during sampling invalidates the probe.
A current-generation heartbeat older than 15 seconds indicates a failure
when collection is available.
Samples older than 15 seconds at acceptance, duplicate or regressing timestamps,
and older generations cannot replace accepted observations.

The ledger preserves incident IDs, observation ordering, and delivery history
across reopening. A restarted workflow needs its own accepted observation to
dispatch or resolve a monitored incident. Fresh known health permits delivery
until recovery qualifies. The existing outbox handles primary delivery, retry,
and fallback. Two consecutive fresh healthy observations in the same generation
qualify for operator resolution. Heartbeat recovery requires distinct reports
both at most 15 seconds old at resolution. Repeated samples of one report
cannot renew its timestamp or supply a second report.
Unknown health, generation changes, and a relapse break the recovery streak.
Acknowledgement stops new delivery claims. A subsequent failure after resolution
opens a new incident.

The fixture drives the clock explicitly and measures detection to first
delivery against 300 seconds. It exercises HTTP 204 and 503 primary responses
and a separate loopback fallback receiver. It also exercises collection loss,
operator scope, stale generation, delayed samples, acknowledgement, transient
recovery, restart, and recurrence. Production cadence, transport and operations
remain outside this fixture.

From the repository root with Node providing `node:sqlite`:

```sh
node --test integration/management/incident-monitor.test.mjs integration/management/incident-monitor-restart.test.mjs
node --test integration/management/tests/incident-delivery.test.mjs integration/management/tests/incident-fallback.test.mjs
node --test integration/management/incident-workflow.test.mjs integration/management/incident-retry.test.mjs
```
