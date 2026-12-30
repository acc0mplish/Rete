# PRD-651 disposable OTP storage and backup checks

Use an unlocked, disposable iOS Simulator with synthetic data only. In your
external XCTest project, create an Objective-C iOS unit-test target with ARC
enabled and link XCTest, Security, and LocalAuthentication. Add exactly these
two Objective-C sources to its Compile Sources as separate translation units:

- `client/src-tauri/tests/otp_simulator_store.m`
- `client/src-tauri/src/totp_store.m` directly from this checkout

Use the original implementation without copying, including, wrapping, or
interposing it. Exclude `otp_keychain.m` and any other OTP implementation.
Add `RETE_DISPOSABLE_KEYCHAIN_TEST=1` to the scheme's Test action environment.
The fixture fails before any Keychain call if the test process lacks the opt-in.
Its compile guard rejects targets outside the iOS Simulator.

Use an ad hoc signature (Sign to Run Locally) only for the external Debug
test target on the simulator. Leave device and release signing unchanged.

On the dedicated iOS 27.3 simulator, the Keychain lookup scoped to `@NO`
returned `kSecAttrSynchronizable` as a non-floating `CFNumber` equal to zero.
The item retained `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, and the
matching `@YES` lookup found no item. The reader accepts `kCFBooleanFalse`
or an integral zero that converts losslessly to a signed 64-bit integer
and compares equal to numeric zero. Missing values, nulls, strings,
floating-point values and nonzero numbers fail the check.

From the repository root, set `OTP_XCTEST_PROJECT`, `OTP_XCTEST_SCHEME`,
`OTP_XCTEST_TARGET`, and `OTP_SIMULATOR_UDID` for your project and disposable
simulator. Run:

```sh
xcodebuild test -project "${OTP_XCTEST_PROJECT:?}" -scheme "${OTP_XCTEST_SCHEME:?}" \
  -sdk iphonesimulator -destination "platform=iOS Simulator,id=${OTP_SIMULATOR_UDID:?}" \
  -parallel-testing-enabled NO \
  -only-testing:"${OTP_XCTEST_TARGET:?}/ReteOtpSimulatorStoreTests/testDisposableStore"
```

Expect one passing XCTest. It checks initial absence, the 65-byte add rejection,
the 64-byte round trip, duplicate rejection, both invalid read capacities,
and exact service, account, accessibility, and synchronization attributes.
The fixture generates identifiers and payloads in memory, writes only the
synthetic item to the disposable simulator Keychain, and clears the mutable
byte buffers. The pre-write and oversized-add absence checks use status-only
lookups across both synchronization states for the generated account and
service. Cleanup deletes and verifies absence with the same exact
non-synchronizable item scope after a successful add. Only the separate
attribute check requests a result. Absence checks require
`errSecItemNotFound`. Missing entitlement or any other unexpected status
fails the fixture. Diagnostics use fixed text and numeric OSStatus codes
when available. If the process terminates before cleanup or cleanup fails,
discard the disposable simulator.

Run the independent client checks from the repository root with Node.js 22.18+
and the client's existing dependencies:

```sh
(cd client && node --test tests/otp-backup-isolation.test.ts)
```

Expect two passing tests. The positive case uses production collection, sealing
and opening. It also decrypts the V1 envelope directly in memory to check the
original JSON bytes. The negative case verifies rejection of OTP fields in
root, toolbar and device records, including authenticated envelopes and a
valid authenticated control. The test uses fixed synthetic metadata and no
Keychain, external service, or saved credentials.

Coverage is limited to the simulator and backup codec. Physical-device lock
and unlock behavior, macOS user Keychain, production signing, and UI or
application logging are outside this fixture's runtime coverage.
