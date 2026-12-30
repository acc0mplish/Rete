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
The app reader remembers the launch revision. If that read fails or the clock
moves backwards, the first fresh matching pair becomes a baseline only.
A later publication must advance the timestamp and use an unseen revision.
Repeated UI reads remain valid while the same pair matches and stays fresh.
If the current heartbeat disappears or the clock is nonfinite, the reader
discards the candidate but keeps its timestamp watermark and seen revisions.
Restoring the same pair before expiry stays unavailable. A new heartbeat with
a later timestamp and unseen revision can recover when its snapshot arrives.
Waiting alone cannot establish liveness or revive a prior revision.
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

## Native lifecycle XCTest

Use a fresh, offline iOS simulator with no production data. The tests pass
synthetic snapshots directly to the production readiness projection and report
publisher, with a JSON round trip in memory for the relaunch cases. The
app-hosted test target launches Rete, which normally looks up its App Group.
The command points the host at a synthetic group identifier so it uses its
isolated simulator app container. Keep the update repository and default server
empty.

From the repository root, set `RETE_SIMULATOR_UDID` to that simulator's UDID.
The Xcode build invokes Cargo, so the command requires DEV-Cache activation and
uses Cargo's offline mode.

```sh
(
  set -e
  : "${RETE_SIMULATOR_UDID:?Set the isolated iOS simulator UDID}"
  source /Users/yong/DEV/Rete/.local/rete-forge/activate || exit 1
  export CARGO_NET_OFFLINE=true
  cd ios
  xcodegen generate
  xcodebuild -project Rete.xcodeproj -scheme Rete -sdk iphonesimulator \
    -destination "platform=iOS Simulator,id=${RETE_SIMULATOR_UDID}" \
    -only-testing:ReteTests/ManagedBroadcastLifecycleTests \
    -only-testing:ReteTests/BroadcastReadinessTests \
    APP_GROUP=group.app.rete.lifecycle-synthetic RETE_BUNDLE_ID=app.rete.ios.lifecycle-synthetic \
    RETE_SERVER= RETE_UPDATE_REPO= test
)
```

The XCTest imports the app module and uses neither CLI fixture flag. It
covers stop, stale generations, relaunch from old snapshots, owned running
and paused states, the snapshot invalidation window, and missing, future,
or expired observations. Actual process relaunch, ReplayKit, and App Group
storage are outside this test's coverage.
