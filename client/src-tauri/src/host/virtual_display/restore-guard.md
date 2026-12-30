# Extension lease departure

Orderly exit and connection loss both drop the host lease. A lease carries
the ownership generation assigned at join. Departure validates it under
the state lock before removing session demand or starting reconnect grace.
A replacement with the same session ID and remaining extension owners
keep their demand.

Windows rechecks demand under the state lock before disabling the device.
After the last extension owner departs, ordinary device cleanup requires
a manager-owned enable, a readable enabled driver, and a known active
local display. Session cleanup still completes when device cleanup is
deferred. Extension departure issues no physical layout write. Privacy
recovery uses its existing isolation state. macOS manages its own virtual
display handle.

Privacy release and startup recovery use the same live topology guard.
A confirmed active local path with a usable source mode preserves the
onsite layout and clears a pending isolation marker. A connected local
output without an active local path permits recovery if the topology
is conclusive and the driver state is readable. If the current manager
owns the enable, it can first disable the driver in that recovery case.
The guard queries again after the disable, which can itself bring back
the local displays. It applies the saved Windows layout only when the
fresh result still calls for recovery, then verifies a viable local path
before clearing the marker.

Unknown or stale topology, no confirmed physical output, and failed or
unverified recovery keep the marker. Runtime recovery retries after a
delay. Startup or shutdown can leave the work pending for the next
attempt. Pending recovery uses the privacy diagnostic and logs the
specific cause. Startup with no isolation marker leaves an enabled
driver alone. An isolation marker authorizes local recovery. Driver
cleanup requires ownership of the enable.

While the marker is pending, a live session can still use a virtual
display when both topology checks confirm no physical output. A separate
fill plan keeps the normal enable backoff. While the virtual output stays
connected but inactive and capture stays empty, attachment can retry after
`PRUNE_RETRY` even if Windows reported success. A suppressed driver restart
waits one poll. Verified recovery discards the fill plan. The fill plan cannot
restart the driver, claim privacy, or clear the marker. Each poll checks
again. A returning physical display or uncertain observation routes back
through the local recovery guard. Session reports cannot authorize recovery.

During isolation a disabled or unreadable driver revokes the privacy
claim immediately. Recovery still runs when normal device use is
unavailable. A successful disable releases ownership before the next
query. A failed verification leaves recovery pending, and an operator
enable cannot grant the manager another disable.

An unreadable driver suspends cleanup permission. A confirmed disabled
device ends ownership. Losing the last extension during a status poll
records the same restriction as dropping its lease. A current manual
layout rebuild or headless resolution change has separate authority.
Both require the same sole live desktop owner, unchanged request and
generation, a manager-owned enabled device and fresh topology. A manual
output count change can use an active local desktop or an active virtual
desktop with no connected physical outputs. Resolution rebuilds require
the latter. Ordinary release never inherits that permission.

Run the portable state and decision tests from the repository root.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
    cargo test --manifest-path client/src-tauri/Cargo.toml --lib host::virtual_display::
```

The state lock covers the last active demand transition and generation
advance together. Explicit off, control release, appearance timeout,
request rejection, privacy takeover and driver failure use the same check.
Removing an already failed request cannot erase that evidence.
