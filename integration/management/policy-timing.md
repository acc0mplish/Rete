# Client policy timing

`organization_policy_timing.rs` sends deterministic signed bundles to the
client crate's `PolicyStore`. An active group policy locks `remote_terminal`.
A device update marked `NextSession` denies the running microphone and
sets file manager access to download-only. The store emits one audited
subsession termination directive and leaves the core session running. The
file manager constraint takes effect at the next module session, and the active
terminal setting remains applied across the update. With stale revocation
data, the file manager is denied while the constraint is pending and allowed
with the constraint after session start at the same evaluation time.

Version 3 arrives before version 2. The lower version is rejected, and
version 3's deny and constraint remain effective. The test ages bundle expiry
and revocation sync independently. The running terminal is allowed at exactly
72 hours on each clock and denied one second later. The microphone deny and
file manager constraint survive both boundaries. A fresh revocation sync and
version 4 carrying the original actions restore access after session start.

The fixture uses the public client enforcement callback and records directives.
Adapter teardown and operator rollout are outside this scenario. Explicit allow
and the local allow fallback have the same observable decision here, so the
test isolates the timing of the constrained allow.
