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

On privacy release, a prior isolation authorizes restoring the local
desktop independently of device ownership. If the final driver check
cannot confirm ownership, the manager skips disable and runs the existing
restore step. Only a successful restore clears the durable isolation
marker and invalidates the cached effective mode. Failure keeps the plan
isolated and retries after a delay. A failed shutdown or startup restore
leaves the marker for the next recovery attempt.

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
