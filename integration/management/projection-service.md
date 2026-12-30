# PRD-683 isolated HostService test

The opt-in Kotlin JVM project at `android/app/projection-test/` sits outside the
Android app's `src/` and uses four original Android host sources: `HostService.kt`, `ProjectionLifecycle.kt`,
`HostState.kt`, and `ShareReadiness.kt`. The test source set also contains inert
app-only substitutes. The Android app's build has no dependency on this project.

From the checkout root, set `JAVA_HOME` to JDK 21 and `KTLIBS` to the absolute
directory containing `android-all-15-robolectric-12650502.jar` and
`kotlinx-coroutines-core-jvm-1.7.3.jar`. Robolectric uses the local uninstrumented
API 35 jar and instruments it in-process. JSON comes from the Android framework.
No Android SDK, licenses, or app manifest are required.

Use an existing private Gradle cache with the repository wrapper distribution,
Kotlin JVM plugin 2.4.21, JUnit 4.13.2, Robolectric 4.14.1 and their transitives,
plus `kotlinx-coroutines-android:1.7.3`. The project resolves
`androidx.test:monitor:1.7.2@aar` and
`androidx.test.espresso:espresso-idling-resource:3.6.1@aar` on a separate
configuration and extracts their `classes.jar` files itself. Populate the same
`GRADLE_USER_HOME` via a private dependency resolution step if needed.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  ./android/gradlew -p android/app/projection-test --offline \
    test --tests '*HostServiceTest'
```

The seven tests call the real `onStartCommand` and assert `START_NOT_STICKY`.
Start and stop intents read the private action constants from `HostService`.
They cover null restart, missing and stale tokens, both missing result extras,
late delivery after cancellation, cancellation with promotion queued, duplicate
starts while claimed and sharing, system stop, and a retired callback delivered
after a replacement starts. A valid result for the current token during
`REQUESTING` leaves the request intact without acquiring or releasing a
projection or starting capture. The same intent starts sharing after approval.

A custom Robolectric manager shadow accepts one fixture result. An in-memory
binder endpoint delivers stop through the framework `MediaProjection` callback
and the service's main looper. The screen stub counts construction and release.
The native stub takes the service's handled start-failure path, avoiding JNI,
event threads, and outbound connections. The active assertion covers projection
ownership and share-state promotion. Device permission UI, system-server
enforcement, successful native startup, capture, audio, and transport remain
outside this fixture.
