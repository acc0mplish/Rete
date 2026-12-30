# Synthetic iOS share report round trip

From the repository root, compile the Foundation-only Swift fixture, emit JSON,
and pass that file to the Node registry test. Each command depends on the
previous command succeeding.

```sh
fixture_dir=$(mktemp -d) &&
  swiftc -D RETE_MANAGED_BROADCAST_FIXTURE \
    ios/Shared/BroadcastReadiness.swift \
    ios/Shared/ManagedBroadcastReport.swift \
    ios/Tests/ManagedBroadcastReportTests.swift \
    -o "$fixture_dir/ios-share-fixture" &&
  "$fixture_dir/ios-share-fixture" > "$fixture_dir/reports.json" &&
  RETE_IOS_SHARE_FIXTURE="$fixture_dir/reports.json" \
    node --test integration/management/ios-share-roundtrip.test.mjs
```

The Node test skips when no fixture path is supplied. A supplied path must
contain the Swift output. The top-level scenario labels are fixture metadata.
Only the individual reports are submitted to the registry.

Controller reports encode the common binding, ordering, platform, and role
fields. Share reports also encode the trusted numeric share generation and a
phase. The caller supplies registry binding and ordering values. Heartbeat
UUIDs, revisions, timestamps, and broadcast keys stay outside the wire format.
Running and paused require a fresh matching heartbeat from the current session.
Explicit local stop can be reported after the heartbeat disappears.

The fixture covers role changes, pause and resume, local heartbeat expiry,
registry receipt expiry, observation epoch rollover, share generation turnover,
stop, and trusted observation revocation. The Node tests check input denial
even with a synthetic input grant. ReplayKit runtime behavior, live reporting,
and trusted binding issuance require separate verification.

## Host publish lifecycle fixture

```sh
fixture_dir=$(mktemp -d) &&
  swiftc -D RETE_MANAGED_BROADCAST_OBSERVATION_FIXTURE \
    ios/Shared/BroadcastReadiness.swift \
    ios/Shared/ManagedBroadcastReport.swift \
    ios/Shared/ManagedBroadcastObservation.swift \
    ios/Tests/ManagedBroadcastObservationTests.swift \
    -o "$fixture_dir/ios-lifecycle-fixture" &&
  "$fixture_dir/ios-lifecycle-fixture" > "$fixture_dir/lifecycle.json" &&
  RETE_IOS_LIFECYCLE_FIXTURE="$fixture_dir/lifecycle.json" \
    node --test integration/management/ios-lifecycle-report.test.mjs
```

The optional Node test consumes Swift output when explicitly supplied. The
fixture uses the same observer and session as the host publish path. It covers
start, pause, resume, heartbeat expiry, superseded revisions, restart, late stop,
and terminal replay. The registry receives only the report fields and denies
input even with a synthetic input grant.

The host accepts an observer bound to an approved registration, numeric share
generation, and initial sequence. The synchronous callback runs on the host
state queue and must not call back into the runner. ReplayKit behavior, App Group
storage behavior on device, and production binding and delivery remain unverified.
