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

The fixture covers consent phases, stop and regrant, late consent, duplicate
sequence, registration and observation changes, background and receipt age,
unknown and disabled access, and controller projection. The test exercises
local JVM output and the synthetic registry. Android lifecycle wiring,
transport, and real devices are outside this verification.
