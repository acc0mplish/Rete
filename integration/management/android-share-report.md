# Android share report round trip

The Kotlin host DTO emits the strict Android share and controller payloads
accepted by the mobile registry. Registration generation, observation epoch,
sequence, and share generation come from the caller. Emit a stop against the
ending share generation when readiness transitions to empty. An ordinary
observation of empty readiness emits unknown. Accessibility uses the existing
foreground freshness check and emits unknown for missing or stale checks.

Default CI skips the JVM round trip only when `RETE_ANDROID_SHARE_FIXTURE_JAR`
is absent. An empty, unreadable, missing or invalid JAR fails the opt-in run.

From the repository root, the coordinator can compile the synthetic JVM
fixture and pass its JSON lines to the existing collector through Node.
This requires `kotlinc`, `java`, and `node` on PATH.

```zsh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  rete_share_fixture_dir=$(mktemp -d) &&
  kotlinc android/app/src/main/java/app/rete/android/host/ShareReadiness.kt \
    android/app/src/main/java/app/rete/android/host/ManagedShareReport.kt \
    android/app/src/test/java/app/rete/android/host/ManagedShareReportTest.kt \
    -include-runtime -d "$rete_share_fixture_dir/android-share.jar" &&
  RETE_ANDROID_SHARE_FIXTURE_JAR="$rete_share_fixture_dir/android-share.jar" \
    node --test integration/management/android-share-roundtrip.test.mjs
```

The DTO fixture covers consent phases, stop and regrant, late consent, duplicate
sequence, registration and observation changes, background and receipt age,
unknown and disabled access, and controller projection. The test exercises
local JVM output and the synthetic registry.

## HostState lifecycle fixture

An explicit caller can attach a fresh `ManagedShareObservation` with an
existing registration envelope and starting share generation. Supply the
next unused counters for the registry's current binding. Sequence runs
across shares, and share generation advances with each request. The clock
must be a side-effect-free elapsed-time source in the access check's time
domain. Supply foreground and access evidence via `updateInput` and consume
the buffered, detached DTOs via `drain`. During sharing each input update
immediately queues a new sequence in the same epoch and share generation.
The caller must signal background, revocation, expiry and renewed checks.
Resuming without a current check leaves input unknown. Outside sharing,
input updates only supply evidence for the next phase.

Attachment takes effect at the next new request. Replacing or detaching the
observation clears its unread buffer. Cancellation and stop close the
current share generation. A replacement request in the same observation
closes the previous generation before opening the next one. Host consent
tokens and stop reasons stay in HostState. This API is opt-in and in-memory.

From the repository root, set `RETE_COROUTINES_JAR` to the absolute path of
the locally available `kotlinx-coroutines-core-jvm` JAR. The extraction keeps
the original `ServerState` variants and `Problem` constructor and omits JSON
parsing and Android-dependent application sources.

```zsh
(
  set -eu
  test -r "${RETE_COROUTINES_JAR:?Set RETE_COROUTINES_JAR to the local JAR}"
  fixture_dir=$(mktemp -d)
  host_src=android/app/src/main/java/app/rete/android/host
  model_src=android/app/src/main/java/app/rete/android/core/Model.kt
  awk '
    BEGIN { print "package app.rete.android.core" }
    /^data class Problem\(/ { problem = 1 }
    problem && /^\) \{/ { print ")"; problem = 0 }
    problem { print }
    /^sealed interface ServerState \{/ { server = 1 }
    server && /^    companion object \{/ { print "}"; server = 0 }
    server { print }
  ' "$model_src" > "$fixture_dir/ServerState.kt"
  kotlinc -classpath "$RETE_COROUTINES_JAR" \
    "$fixture_dir/ServerState.kt" "$host_src/HostState.kt" \
    "$host_src/ShareReadiness.kt" "$host_src/ManagedShareReport.kt" \
    "$host_src/ManagedShareObservation.kt" \
    android/app/src/test/java/app/rete/android/host/ManagedShareObservationTest.kt \
    -include-runtime -d "$fixture_dir/android-lifecycle.jar"
  java -cp "$fixture_dir/android-lifecycle.jar:$RETE_COROUTINES_JAR" \
    app.rete.android.host.ManagedShareObservationTest > "$fixture_dir/lifecycle.jsonl"
  RETE_ANDROID_LIFECYCLE_FIXTURE="$fixture_dir/lifecycle.jsonl" \
    node --test integration/management/android-lifecycle-report.test.mjs
)
```

The Node test independently reads the generated JSONL and checks strict
payloads, registry projections, replay rejection and registration replacement.
Default CI skips this test when the fixture environment variable is absent.
Production transport, Android callbacks on devices, and OS permission state
are outside the synthetic fixture.

## One-shot projection consent

The approved request token must claim an acquisition before the service calls
`getMediaProjection`. Claiming keeps the reported phase at approved. The
service registers the projection stop callback before posting capture start
to the main handler. The acquisition must still own the same readiness
state to enter sharing. Local stop or destruction retires the acquisition.
System stop uses the owner captured at callback registration, so a late
callback cannot erase a replacement approval or its stop reason.

From the repository root, set `JUNIT_JAR` and `HAMCREST_JAR` to absolute paths
for local JUnit 4.13.2 and Hamcrest Core 1.3 JARs. Run the pure JVM suites
with `kotlinc` and `java` on PATH.

```zsh
(
  set -eu
  test -r "${JUNIT_JAR:?Set JUNIT_JAR to the local JAR}"
  test -r "${HAMCREST_JAR:?Set HAMCREST_JAR to the local JAR}"
  fixture_dir=$(mktemp -d)
  host_src=android/app/src/main/java/app/rete/android/host
  host_test=android/app/src/test/java/app/rete/android/host
  deps="$JUNIT_JAR:$HAMCREST_JAR"
  kotlinc -classpath "$deps" "$host_src/ShareReadiness.kt" \
    "$host_src/ProjectionLifecycle.kt" "$host_test/ProjectionLifecycleTest.kt" \
    "$host_test/ShareReadinessTest.kt" "$host_test/ProjectionConsentTest.kt" \
    -include-runtime -d "$fixture_dir/projection-consent.jar"
  java -cp "$fixture_dir/projection-consent.jar:$deps" org.junit.runner.JUnitCore \
    app.rete.android.host.ProjectionLifecycleTest \
    app.rete.android.host.ShareReadinessTest app.rete.android.host.ProjectionConsentTest
)
```

The lifecycle suite drives the same code as the service with synthetic
projection ownership, callbacks, and a manual queue. Android service
compilation, callback delivery timing, and platform permission enforcement
require separate verification.
