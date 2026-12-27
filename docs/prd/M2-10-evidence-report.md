# M2-10 macOS notarization and iOS signing evidence report

- Date: 2026-12-27
- Base snapshot: `0be098d` (main; isolated worktree branch `m2rw/w8`)
- Scope: `docs/prd/M2-issues.md` M2-10, `docs/prd/M2-issue-map.md` gap 7 and the
  pending Apple credential decision, `docs/prd/M2-decision-record.md` P4/P5/D5,
  `docs/building.md`, `docs/ios.md`, `.github/workflows/release.yml`,
  `client/src-tauri/tauri.macos.conf.json`, signing scripts, iOS build/signing
  scripts and tests.
- Status: **Repository-side signing/notarization wiring is implemented and
  locally verified. Real Apple credential execution is externally blocked and
  is not claimed as passed.** No Apple Developer Team ID, Developer ID
  certificate, notary API key/Apple ID password, provisioning profile or signed
  IPA was available in this worktree. The report separates locally executed
  evidence from blocked external evidence.

## 1. Verdict summary

| M2-10 acceptance criterion | Repository implementation | Local verification | External evidence |
|---|---|---|---|
| macOS shipped packages are Developer ID signed, Hardened Runtime, notarized/stapled, and pass `codesign --verify --deep --strict --verbose=2`, `spctl --assess --type execute --verbose=4`, `xcrun stapler validate` | Implemented: `tauri.macos.conf.json` no longer hardcodes ad-hoc `-` and enables `hardenedRuntime`; `scripts/signing/macos-sign-notarize.sh` signs nested helpers/deepest-first, signs app with entitlements, signs dmg, notarizes via `notarytool`, staples app/dmg, runs `verify_macos_bundle.py`; `release.yml` runs it for the macOS release job | Script syntax, contract, fail-closed tests, credential checks and verifier unit tests pass (section 6). Real signing/notarization not executed | **BLOCKED**: needs `RETE_MACOS_SIGNING_IDENTITY`, `.p12` secrets and notary credentials; then run the release macOS job or local script and attach command output |
| Clean-Mac launch without `xattr -dr`; release notes and `docs/building.md` ad-hoc guidance updated | `release.yml` release notes now say Developer ID signed + notarized/stapled and remove the `xattr -dr` requirement; `docs/building.md` documents release signing, local ad-hoc behavior, keychain/expiry/nested order | Docs contract test passes | **BLOCKED**: clean-Mac quarantine-free install/launch proof requires a real signed/notarized artifact |
| iOS IPA is signed with real Apple signing (app + broadcast extension + App Group entitlements/provisioning), passes `codesign -dv`, `security cms -D`, entitlement/App Group checks, and release workflow publishes signed IPA | Implemented: `build-ipa.sh` release-required signed path (manual per-target profiles), `configure-signing.sh`, `provisioning_profile.py`, `verify_signed_ipa.py`, `project.yml` per-target profile settings, release workflow secrets and `RETE_IOS_REQUIRE_SIGNING=1`, asset name `Rete_<version>_<profile>_ios.ipa` | Credential preflight tests, profile validator tests, IPA verifier unit tests, shell contract tests pass | **BLOCKED**: needs team ID, signing certificate, app/broadcast provisioning profiles and export method decision; then release iOS job produces `build/Rete.ipa` and runs verifier |
| Signed iOS build installed/run on device (or decided distribution path) and `docs/ios.md` updated | `docs/ios.md` updated with signed release build, secrets, profile/App Group, export method and verification; update asset suffix aligned to `ios.ipa` | Docs contract test and iOS updater test fixture update complete | **BLOCKED**: device install/run or TestFlight/App Store distribution path requires Apple credentials and user export-method/App Store decision |
| Release CI fails on missing signing credentials (no silent unsigned publish) and key material is not committed | `scripts/signing/check-release-credentials.mjs` runs as preflight in both macOS and iOS jobs; iOS sets `RETE_IOS_REQUIRE_SIGNING=1` and manual mode is required; Windows/Linux/Android behavior unchanged; secrets only from GitHub Secrets | Node credential preflight tests cover missing/partial/ad-hoc credentials; workflow contract tests verify preflight calls and no fallback; no key material added | CI run link **NOT AVAILABLE** (worktree was not pushed; this report does not invent a run URL) |

## 2. What changed

### macOS

- `client/src-tauri/tauri.macos.conf.json`:
  - removed `"signingIdentity": "-"` (no ad-hoc release default);
  - kept `entitlements: "Entitlements.plist"` and `infoPlist`;
  - set `"hardenedRuntime": true`.
  - Tauri receives the Developer ID identity through `APPLE_SIGNING_IDENTITY`,
    injected by the release workflow from the `RETE_MACOS_SIGNING_IDENTITY`
    secret.
- `scripts/signing/macos-keychain.sh`:
  - creates an ephemeral keychain under `$RUNNER_TEMP` (or
    `RETE_MACOS_KEYCHAIN_PATH`), imports `RETE_MACOS_CERTIFICATE_BASE64` with
    `RETE_MACOS_CERTIFICATE_PASSWORD`, configures key partition list/search
    list/default, verifies the identity with `security find-identity -v -p
    codesigning`, logs certificate subject/expiry, fails on missing/expired
    identity, and supports `--cleanup`.
- `scripts/signing/macos-sign-notarize.sh`:
  - rejects empty/ad-hoc/non-Developer-ID identities and missing notary
    credentials before signing;
  - signs loose Mach-O helpers/dylibs/frameworks deepest-first, then embedded
    bundles, then the app with `--options runtime --timestamp --entitlements`;
  - creates and signs the dmg, notarizes app (zip) and dmg through
    `xcrun notarytool submit --wait --output-format json`, prints
    `xcrun notarytool log <id>` on failure, staples with `xcrun stapler staple`,
    validates with `xcrun stapler validate`, and runs the bundle verifier.
- `scripts/signing/verify_macos_bundle.py`: checks
  `codesign --verify --deep --strict --verbose=2`, Developer ID authority,
  Hardened Runtime flag, entitlement preservation from `Entitlements.plist`,
  `spctl --assess --type execute --verbose=4`, and `xcrun stapler validate` for
  app/dmg.
- `scripts/signing/check-release-credentials.mjs`: fail-closed preflight for
  macOS and iOS credential contracts.

### iOS

- `ios/scripts/build-ipa.sh`:
  - when `RETE_IOS_REQUIRE_SIGNING=1` (release CI), missing `TEAM_ID` or
    non-manual signing fails instead of producing an unsigned IPA;
  - manual signing path calls `configure-signing.sh`, archives with
    `CODE_SIGN_STYLE=Manual`, per-target
    `RETE_IOS_APP_PROFILE_SPECIFIER` / `RETE_IOS_BROADCAST_PROFILE_SPECIFIER`,
    and writes `ExportOptions.plist` with `signingStyle=manual` plus the
    `provisioningProfiles` mapping for the app and broadcast extension;
  - automatic signing remains available for local `TEAM_ID` use with a signed-in
    Xcode account; unsigned local ad-hoc builds remain when `TEAM_ID` is unset
    and `RETE_IOS_REQUIRE_SIGNING` is not set;
  - signed exports are copied to `build/Rete.ipa` and verified with
    `ios/scripts/verify_signed_ipa.py` before success.
- `ios/scripts/configure-signing.sh`, `ios/scripts/provisioning_profile.py`:
  - create an ephemeral keychain/import the signing certificate, install app and
    broadcast provisioning profiles, validate profile team, expiry, bundle id,
    App Group entitlement and team identifier, and export profile UUIDs.
- `ios/scripts/verify_signed_ipa.py`:
  - extracts the IPA safely, checks app and extension bundle identifiers,
    `codesign --verify --strict` (deep for the app), `codesign -dv --verbose=4`
    TeamIdentifier/authority, signed entitlements (`application-identifier`,
    team id, `com.apple.security.application-groups`), and
    `security cms -D -i embedded.mobileprovision` for both targets.
- `ios/project.yml`: added per-target
  `PROVISIONING_PROFILE_SPECIFIER` references for manual signing; existing
  App Group `group.app.rete.ios` and entitlements remain single-source for the
  base build (`group.<bundle-id>`).
- Asset naming alignment: `ios/Rete/Core/Updater.swift` and
  `ios/Tests/UpdateTests.swift` now use `ios.ipa` (no `ios-unsigned.ipa`);
  `release.yml` publishes `Rete_<version>_<profile>_ios.ipa`;
  `.github/scripts/sign-update.test.mjs` and the Android negative checksum
  fixture were aligned.

### Release workflow (`release.yml`)

- Added documented secret contract in the header.
- macOS job: preflight credential check, keychain import, Tauri app-only build
  (`--bundles app`), `macos-sign-notarize.sh` packaging/signing/notarizing/
  stapling/verification, and `always()` temporary keychain cleanup.
- iOS job: preflight credential check, `RETE_IOS_REQUIRE_SIGNING: "1"` with
  manual signing secrets, signed IPA collection as
  `Rete_${VERSION}_${RETE_PROFILE}_ios.ipa`.
- Release notes: macOS now described as Developer ID signed + notarized/stapled
  without quarantine workaround; iOS described as signed with the configured
  distribution path and no App Store Connect upload.

### Documentation

- `docs/building.md`: replaced stale ad-hoc-only macOS notes; added Apple
  signing/notarization section covering identity injection, secrets,
  keychain, certificate expiry, nested signing order, notarization/stapling,
  verification commands, fail-closed policy, and iOS signed release contract.
- `docs/ios.md`: updated Updates and Building sections for signed releases,
  secret names, `group.<bundle-id>` App Group validation, export methods,
  `verify_signed_ipa.py`, signed `build/Rete.ipa`, and
  `Rete_<version>_<profile>_ios.ipa`.

## 3. Secret and environment contract

Values are supplied only through GitHub Actions secrets or the local
environment; none are committed to the repository or docs.

| Scope | Name | Purpose |
|---|---|---|
| macOS | `RETE_MACOS_SIGNING_IDENTITY` | Full Developer ID Application identity (`Developer ID Application: ... (TEAMID)`) |
| macOS | `RETE_MACOS_CERTIFICATE_BASE64` | Developer ID Application `.p12` base64 |
| macOS | `RETE_MACOS_CERTIFICATE_PASSWORD` | `.p12` password |
| macOS | `RETE_NOTARY_KEY_P8_BASE64` | App Store Connect API key `.p8` base64 (preferred) |
| macOS | `RETE_NOTARY_KEY_ID` | API key ID |
| macOS | `RETE_NOTARY_ISSUER_ID` | API issuer UUID |
| macOS | `RETE_NOTARY_APPLE_ID`, `RETE_NOTARY_PASSWORD`, `RETE_NOTARY_TEAM_ID` | Apple ID notarization alternative |
| macOS local optional | `RETE_NOTARY_KEY_P8_PATH`, `RETE_NOTARY_KEYCHAIN_PROFILE`, `RETE_MACOS_KEYCHAIN_PATH`, `RETE_MACOS_ENTITLEMENTS` | Local alternatives |
| macOS/iOS local | `APPLE_SIGNING_IDENTITY` | Tauri-injected signing identity |
| iOS | `RETE_IOS_TEAM_ID` | Apple Developer team ID |
| iOS | `RETE_IOS_SIGNING_IDENTITY` | `Apple Development: ...` or `Apple Distribution: ...` |
| iOS | `RETE_IOS_SIGNING_CERTIFICATE_BASE64`, `RETE_IOS_SIGNING_CERTIFICATE_PASSWORD` | `.p12` and password |
| iOS | `RETE_IOS_PROVISIONING_PROFILE_APP_BASE64` | App profile for the resolved app bundle id |
| iOS | `RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64` | Broadcast extension profile (`<app bundle id>.broadcast`) |
| iOS | `RETE_IOS_EXPORT_METHOD` | Optional; defaults to `development`; `ad-hoc`, `app-store-connect`, `enterprise` |
| iOS release | `RETE_IOS_REQUIRE_SIGNING=1` | Set by workflow; fail closed without manual signing inputs |
| iOS local optional | `RETE_IOS_PROVISIONING_PROFILE_APP`, `RETE_IOS_PROVISIONING_PROFILE_BROADCAST`, `RETE_IOS_APP_GROUP`, `RETE_IOS_SIGNING_KEYCHAIN_PATH`, `RETE_IOS_PROVISIONING_PROFILE_DIR` | Local file overrides / overrides |

No certificate, `.p8`, `.p12`, provisioning profile, password, base64 secret
value or private key was added to the repository. `RETE_UPDATE_*` and Android
`RETE_ANDROID_*` secrets are unchanged.

## 4. Fail-closed behavior

- `check-release-credentials.mjs` fails the job when any required signing
  variable is missing, identity is `-`/non-Developer-ID, notary credentials are
  incomplete/ambiguous, export method is invalid, or the signing certificate
  kind does not match the export method.
- `macos-sign-notarize.sh` refuses ad-hoc identity, missing entitlements,
  missing notary credentials and bad app paths; it never falls back to
  `codesign --sign -`.
- `macos-keychain.sh` fails when the identity is absent or expired and does not
  print secret values.
- `build-ipa.sh` with `RETE_IOS_REQUIRE_SIGNING=1` fails without team ID or
  manual profile/certificate inputs, exports a signed IPA, and fails if
  `verify_signed_ipa.py` rejects it.
- Local builds without release secrets may still produce ad-hoc/unsigned
  artifacts (documented), but release CI cannot silently publish them.

## 5. Operational notes

- **Keychain:** both platforms create ephemeral keychains from base64
  certificate secrets, configure partition lists and search/default keychains,
  and never persist key material in the workspace. The macOS workflow deletes
  its temporary keychain in an `always()` step.
- **Expiry:** `security find-identity -v -p codesigning` excludes expired
  identities and the scripts fail if the requested identity is unavailable;
  the macOS script also runs `openssl x509 -checkend 0` and logs subject/enddate.
  Provisioning profiles are checked against `ExpirationDate`. Renew Developer ID
  certificates, provisioning profiles, Apple Developer membership and notary
  API keys/app-specific passwords before expiry and rotate GitHub secrets.
- **Nested signing order:** loose Mach-O binaries first (deepest paths first),
  then embedded bundles (`.framework`, `.xpc`, `.appex`, `.app`, `.bundle`,
  `.plugin`), then the app with Hardened Runtime and entitlements, then dmg.
  Notarizing/stapling the app before creating the dmg ensures the dmg contains a
  stapled app; the dmg is then signed, notarized and stapled separately.
- **App Group single source:** the base build derives `group.<bundle-id>` from
  the resolved iOS bundle id and verifies the same App Group in both provisioning
  profiles, signed app/extension entitlements and `project.yml`. White-label
  plans that override the bundle id still use the project's base App Group
  declaration; general white-label App Group derivation remains the documented
  resolver limitation outside M2-10.
- **Export method / App Store:** `development` remains the script default
  (existing repo default) until the user decides the release export method and
  whether App Store Connect upload is needed. The workflow exports a signed IPA
  only; it does not upload to App Store Connect.

## 6. Locally executed verification evidence (2026-12-27)

These commands were run in the worktree at base `0be098d` after the changes in
this report. They verify repository wiring, tests, syntax, consistency and
secret-free configuration; they do not substitute for real Apple credential
runs.

| Command | Result |
|---|---|
| `bash -n scripts/signing/macos-keychain.sh scripts/signing/macos-sign-notarize.sh ios/scripts/build-ipa.sh ios/scripts/configure-signing.sh ios/scripts/build-rust.sh ios/scripts/sim-run.sh` | Passed (exit 0) |
| `python3 -m py_compile scripts/signing/verify_macos_bundle.py scripts/signing/test_signing_contracts.py scripts/signing/test_verify_macos_bundle.py ios/scripts/provisioning_profile.py ios/scripts/verify_signed_ipa.py ios/scripts/test_signing.py` | Passed (exit 0) |
| `node --test scripts/signing/check-release-credentials.test.mjs` | 8 passed, 0 failed |
| `node --test .github/scripts/sign-update.test.mjs` | 12 passed, 0 failed |
| `python3 -m unittest scripts/signing/test_signing_contracts.py scripts/signing/test_verify_macos_bundle.py ios/scripts/test_signing.py` | 23 tests OK (shell syntax/fail-closed behavior, workflow/config contracts, macOS verifier helpers, provisioning profile and signed IPA validators) |
| `python3 -m unittest ...` (per-file run for evidence) | `test_signing_contracts.py`: 12 OK; `test_verify_macos_bundle.py`: 4 OK; `ios/scripts/test_signing.py`: 7 OK |
| `python3 scripts/ci/test_identity_single_source.py` | 28 tests OK |
| `python3 scripts/ci/check_identity_single_source.py --check --root .` | OK: 8 checks, 0 failed, 0 unexpected hardcoded occurrences, 0 scanner errors |
| `python3 scripts/ci/check_rename_readiness.py --check` | OK: 0 unallowlisted rename-target occurrences, 0 unresolved appendix E decisions |
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | `FAIL 0 / WARN 0` |
| `python3 docs/prd/check_appendices.py docs/prd` | PASS (`fails=0`) |
| `python3 scripts/string_guard.py` | OK: no new or increased Han strings (baseline unchanged; baseline file untouched) |
| YAML parse of `.github/workflows/release.yml` and `ios/project.yml` | Both parsed as YAML objects |
| `git diff --check` | No whitespace errors |

Note: the `scripts/signing/test_signing_contracts.py` shell behavior tests
confirm that `macos-keychain.sh` fails without credentials,
`macos-sign-notarize.sh` rejects ad-hoc identity and fails without notary
credentials before touching an app, and `configure-signing.sh` fails closed
without team/identity. They do not perform real Apple signing.

## 7. Blocked external evidence (not executed, not faked)

The following require Apple credentials/assets that were not available in this
worktree and remain external blockers:

1. **macOS Developer ID + notarization**
   - Required: Developer ID Application certificate (`.p12` + password), valid
     notary API key or Apple ID app-specific password, team identity.
   - Commands to run in CI or locally with secrets:
     - `scripts/signing/macos-keychain.sh`
     - `scripts/signing/macos-sign-notarize.sh --app <Rete.app> --dmg <Rete.dmg> --entitlements client/src-tauri/Entitlements.plist`
     - `codesign --verify --deep --strict --verbose=2 <Rete.app>`
     - `spctl --assess --type execute --verbose=4 <Rete.app>`
     - `xcrun stapler validate <Rete.app>` and `xcrun stapler validate <Rete.dmg>`
     - `xcrun notarytool log <submission-id> ...` on failure
   - Missing evidence: actual notarization output, stapler validation output,
     clean-Mac quarantine-free install/launch check, release CI run URL.
2. **iOS signed IPA**
   - Required: `RETE_IOS_TEAM_ID`, signing identity/certificate, app and
     broadcast provisioning profiles containing the App Group, and the user's
     export-method decision (`development` default or `ad-hoc` /
     `app-store-connect` / `enterprise`).
   - Commands after credentials:
     - `RETE_IOS_REQUIRE_SIGNING=1 ... ios/scripts/build-ipa.sh`
     - `ios/scripts/verify_signed_ipa.py --ipa build/Rete.ipa ...`
     - `codesign -dv --verbose=4 <Payload/Rete.app>` and
       `<Payload/Rete.app/PlugIns/ReteBroadcast.appex>`
     - `security cms -D -i <Payload/Rete.app/embedded.mobileprovision>` (and
       extension profile)
     - `xcodebuild -exportArchive` log from the release job
   - Missing evidence: signed IPA, actual `codesign`/`security cms` output,
     device install/run (or TestFlight/App Store path), release CI run URL.
3. **App Store Connect upload:** not implemented by design; whether upload is
   needed remains a user decision (P4/P5 ownership accepted; external
   credentials and export/store decision pending).
4. **CI release run link:** not available because this wave must not push; the
   existing workflow's release job will execute these steps when credentials are
   configured.

## 8. Acceptance checklist mapping

- [ ] macOS Developer ID signed + Hardened Runtime + notarized/stapled with
  `codesign`/`spctl`/`stapler` output — **implemented; real output blocked**
- [ ] Clean-Mac launch without `xattr -dr`; release notes and `docs/building.md`
  updated — **docs/notes updated; clean-Mac proof blocked**
- [ ] iOS signed IPA with app/extension/App Group provisioning and
  `codesign`/`security cms`/entitlement verification; workflow publishes signed
  IPA — **implemented; real output blocked**
- [ ] Signed iOS build device install/run or distribution-path evidence;
  `docs/ios.md` updated — **docs/script updated; device evidence blocked**
- [ ] Release CI fails on missing signing credentials and no key material
  committed — **implemented and locally tested; CI run pending**

## 9. Files changed in this task

- `client/src-tauri/tauri.macos.conf.json`
- `scripts/signing/check-release-credentials.mjs`
- `scripts/signing/check-release-credentials.test.mjs`
- `scripts/signing/macos-keychain.sh`
- `scripts/signing/macos-sign-notarize.sh`
- `scripts/signing/verify_macos_bundle.py`
- `scripts/signing/test_signing_contracts.py`
- `scripts/signing/test_verify_macos_bundle.py`
- `ios/project.yml`
- `ios/scripts/build-ipa.sh`
- `ios/scripts/configure-signing.sh`
- `ios/scripts/provisioning_profile.py`
- `ios/scripts/verify_signed_ipa.py`
- `ios/scripts/test_signing.py`
- `ios/Rete/Core/Updater.swift`
- `ios/Shared/L10n.swift`
- `ios/Tests/UpdateTests.swift`
- `android/app/src/test/java/app/rete/android/core/UpdateCheckTest.kt`
- `.github/workflows/release.yml`
- `.github/scripts/sign-update.test.mjs`
- `docs/building.md`
- `docs/ios.md`
- `docs/prd/M2-10-evidence-report.md`
