# M4 product entitlement and white-label design (2026-12-25)

- Scope: issue #33 (former M0-11), `ui.branding` only. PRD-3 section 10 and
  PRD-rest appendix F are the normative requirements; this document records
  the M4 implementation decisions, validation rules and remaining open
  decisions.
- Status: pure core (`crates/rete-module/src/entitlement/`), adapter
  (`crates/rete-entitlement/`), local fixture tool and the desktop client
  P-256 updater's brand/profile/channel/key-id and asset binding checks are
  implemented. Product decisions accepted on 2026-12-26 are recorded in
  `docs/prd/M2-decision-record.md` (P1-P3, P7, P8, P10; see section 7).
  The 2026-12-27 integration slice adds the `ui.branding` seed
  `OnEntitlementExpire` declaration and production runtime dispatch, the
  shipping entitlement configuration source (`entitlement.json`),
  branded-palette expiry/missing-token policy (white-label P2 build licence
  always applies; base palette only while valid), white-label web-console
  build-licence status, and per-brand desktop release-workflow jobs with
  brand-bound desktop manifests. Hosted issuance/payment/accounts (P8) remain
  deferred; actual production issuer keys, organization IDs, brand configs and
  secrets, brand release repository/tag selection, signing-key rotation and
  remaining packaging/mobile/web-branding items remain external/product
  blockers, so issue #33 stays open.
- Rename gate status (2026-12-27): the user-ordered rename gate (`개명 rrgo`,
  superseded in the same day by `레거시 유지 필요없음 다바꿔`) is fully
  executed. All code/documentation paths and identifiers — including app IDs
  (`app.rete.*`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`),
  persisted OS identifiers, `RETE_*` environment variables and `rete-*`
  signing/derived domains — use Rete names only. No legacy alias, fallback or
  dual acceptance remains. Final CI evidence is pending.

## 1. Product token byte format (M4 decision)

The token is a canonical CBOR array of seven elements:

```text
[
  grant:       tstr       "ui.branding" (the only product grant),
  target_type: u8         0 = organization, 1 = device,
  target_id:   bstr 16    organization ID or device ID,
  issued:      u64        Unix seconds,
  expires:     u64        Unix seconds,
  issuer:      bstr 16    issuer key ID,
  signature:   bstr 64    Ed25519 signature,
]
```

- Canonical CBOR rules are the same as policy bundles: definite lengths,
  shortest integer/length encoding, no trailing bytes, no indefinite items.
- `issuer` key ID is the first 16 bytes of `SHA-256(issuer public key)`,
  matching the existing policy issuer key-ID rule. Trusted issuer entries
  carry a public key and key ID; verification rejects an entry whose key ID
  does not match its public key.
- Signing input: `rete-entitlement-v1 || 0x00 || u32 BE body_length ||
  canonical CBOR array(6)` of the six elements before the signature, with the
  array header rewritten from 7 to 6. Signature algorithm: Ed25519 over that
  byte string.
- Validity window: `issued <= expires` is required. With a matching target
  and valid signature:
  - `now > expires` => `Expired` (`entitlement_expired`);
  - `now < issued` => `Absent` (`entitlement_required`, not yet valid);
  - otherwise `Valid`.
  `now == issued` and `now == expires` are valid.
- Verification order: decode canonical CBOR, find trusted issuer by key ID,
  confirm key ID/public key binding, match target type and target ID, verify
  the signature, then apply the time rules. Target and signature are checked
  before expiry so a tampered or wrong-target expired token maps to `Absent`
  (`entitlement_required`), not `Expired`.
- Target matching is type-bound: an organization token matches only the local
  organization ID (and never a device ID); a device token matches only the
  local device ID. An unbound local organization (`None`) cannot match an
  organization token.
- No revocation list and no phone-home. A token ends only by expiry; the
  product token verdict maps directly to the M0-07 three-state input
  (`Valid`, `Absent`, `Expired`).

### Offline token file

- A token file is a single raw canonical CBOR token (no envelope, no trailing
  bytes), size limit 4 KiB (`MAX_TOKEN_FILE_BYTES`).
- A missing or empty file maps to `Absent(NoToken)`.
- Malformed or oversized files map to `Absent(InvalidToken)`.
- Verification reads only the local file and supplied trusted issuer keys;
  there is no network call.

## 2. Fourth-layer mapping and default-theme fallback

- `EntitlementVerdict::state()` supplies `EntitlementState` for the M0-07
  decision input. Reasons: `Valid` => no reason; `Absent` =>
  `entitlement_required`; `Expired` => `entitlement_expired`.
- `resolve_theme_fallback(state)` selects the branding theme only for
  `Valid`; `Absent` and `Expired` select the default theme with the matching
  reason.
- `decision::entitlement_effect(state)` is unchanged and tested again on the
  M4 path: `default_theme = true` for absent/expired, and
  `cuts_session`, `cuts_connection`, `cuts_other_modules` are all `false`.
  `ui.branding` is the only module inspected by the entitlement layer; other
  modules ignore the verdict.

### Expiry hook dispatch

- `entitlement::hooks::dispatch_entitlement_expire(verdict, manifests)` maps
  an offline verdict and manifest `lifecycle_hooks` to `OnEntitlementExpire`
  invocations (PRD-1 consumer-free field table assigns this consumer to the M4
  product checker). Only `Expired` emits invocations; `Valid` and `Absent`
  emit none. Each manifest declaring the hook receives one invocation in
  manifest order.
- The dispatch result also carries `entitlement_effect(verdict.state())`, so
  the frozen no-cut guarantee (`cuts_session`, `cuts_connection`,
  `cuts_other_modules` all `false`) travels with the hook list.
- Dispatch is pure and does not track transitions; the caller invokes it when
  a verdict becomes expired. The seed `ui.branding` manifest now declares
  `[OnEntitlementExpire]` (generated seed corpus and `M0-04-seed-sources.md`
  updated); the other 60 seeds stay empty and no M1 hooks are added.
- Production runtime consumption (desktop): `client/src-tauri/src/entitlement.rs`
  wraps the pure dispatch with `EntitlementDispatcher` (seed manifests,
  logging sink, panic isolation like the M1 dispatcher), a transition tracker
  (`EntitlementExpiryTracker`: fires once per transition into `Expired`,
  resets on valid/absent) and a process-wide production consumer invoked by
  `appInfo` evaluation plus a startup/60-second monitor. Expired transitions
  dispatch the `ui.branding` `OnEntitlementExpire` invocation once to the host
  sink; sessions/connections/other modules are never cut. White-label builds
  have no runtime token check (P2) and report the build-licence status without
  dispatching token-expiry hooks.

## 3. White-label build setting

The brand settings come from one strict JSON document loaded by
`rete-entitlement::white_label::load_white_label_config` (64 KiB limit).
Unknown fields at any level are rejected (`deny_unknown_fields`), so the
branding config cannot add P8-forbidden overrides such as manufacturer,
license notice, approval screen, warning text, session indicator or
emergency stop. Schema and validation live in
`rete-module::entitlement::white_label`.

### Fields and validation rules

| Field | Rule |
|---|---|
| `schema_version` | Must be `1`. |
| `brand_id` | Lowercase `[a-z0-9-]`, starts alphanumeric, no trailing `-`, 1..=32 chars; not reserved (`rete`, `base`, `default`). |
| `profile` | Existing build profile (`full`, `controller`, `agent`, `relay`, `web-console`). |
| `display_name` | Non-empty, trimmed, 1..=64 characters, no control characters. |
| `icon_asset` | Required local asset path. |
| `logo_asset` | Optional local asset path. |
| Theme `light`/`dark` palette | `accent`, `background`, `foreground`, `surface`, `on_accent`, `danger`, each `#RRGGBB`. |
| `bundle_id` | Reverse-DNS style, >= 2 segments, ASCII alnum/hyphen segments, <= 155 bytes; differs from base `app.rete.client`; second segment equals `brand_id` (case-insensitive) so two brands cannot share the same identifier. |
| `application_id` | Same rules as `bundle_id`, second segment equal to `brand_id`; differs from base `app.rete.android`. |
| `data_path` | Single `[A-Za-z0-9._-]` name, starts alphanumeric, no trailing `.`, <= 64 chars; differs from base `rete` (case-insensitive); Windows reserved device names rejected; equals `brand_id` or starts with `brand_id` followed only by `_` or `.` (case-insensitive, unambiguous brand boundary). |
| `service_identifier` | Same single-name rules, <= 128 chars; differs from base `Rete` service identifier. |
| `virtual_device_identifier` | Same single-name rules; differs from base `rete-virtual-display`. |
| `update_channel` | Exact `{stable|prerelease}-{brand_id}-{profile}`. |
| `update_asset_name` | Template <= 128 bytes, literal `[A-Za-z0-9._-]` only, containing each `{brand}`, `{profile}`, `{version}`, `{target}` exactly once; no path separators; no adjacent placeholders; `{brand}` and `{profile}` must be bounded by `_`, `.` or an end. |
| `update_signing_key_id` | 32 hex chars in JSON; non-zero 16-byte key ID. |
| `default_server` | Non-empty `host[:port]` or `[IPv6][:port]`, no scheme/path/query/userinfo, port 1..=65535, valid host labels; bracketed host must parse as a real IPv6 address. Same authority style as the base build setting. |

Local asset paths must be relative, use `/` separators, have no `.`/`..`
segments, no backslash, no `:`/URL scheme, and have a supported image
extension (`png`, `ico`, `icns`, `webp`, `jpg`, `jpeg`). SVG is rejected in M4 so a branded asset cannot carry scripts, CSS or external references; raster-only keeps the P8 no-external-load rule enforceable without an SVG sanitizer.
`load_local_asset` canonicalizes both the build root and the asset and
rejects paths escaping the root (including symlink escapes). Both the config
loader and asset reader require a regular file and read at most the limit
plus one byte (`Read::take`), so a special file or a file growing after the
size check cannot bypass the cap.

### App-info and P8 attribution

- `AppInfo` always carries the fixed manufacturer `sqlpxc`, the MIT copyright
  line and the full MIT permission notice, plus the actual bundle ID,
  application ID, data path, service identifier and virtual display
  identifier. `AppInfo::base` and `WhiteLabelConfig::app_info` both populate
  these fields; brands cannot override them.
- `BrandTheme` is the display-only surface passed to `ui.branding`: display
  name, icon asset, optional logo asset and the light/dark theme bundle. It
  has no attribution, license, identifier, approval-screen, session-indicator
  or warning-text fields. `WhiteLabelConfig::brand_theme` validates the config
  before returning the theme.
- White-label builds have no runtime token check (appendix F) and use brand
  settings as defaults. 2026-12-26 accepted decision P2 (`M2-decision-record.md`):
  a white-label build keeps its brand without a runtime token as a build
  licence using the embedded brand settings (resolves the PRD-rest chapter 20
  open question; implementation status unchanged).

## 4. Brand update key separation and asset binding

- `BrandUpdateTrust` registers one update key per brand and rejects duplicate
  brands, shared key IDs, shared public keys and entries whose key ID does not
  equal `derive_key_id(public_key)`. Key IDs follow the same SHA-256(public
  key) first-16-bytes rule via `BrandUpdateKey::new`; `from_entries` and
  `insert` take the existing `IdentityCrypto` port to verify the binding.
- `BrandUpdateTrust::accept(config, artifact)` verifies the artifact brand,
  profile, channel, signing key ID and rendered asset name against the local
  white-label config, and returns the brand key that must verify the update
  signature.
- Asset names render from the config template with
  `brand_id`, `profile`, `version` and `target`; cross-brand and
  cross-profile asset names are rejected.
- Tests use real Ed25519 keys to prove brand A signatures do not verify under
  brand B's key.

### Client updater wiring (P-256 envelope)

The desktop updater (`client/src-tauri/src/update/`) keeps the existing ECDSA
P-256 JSON envelope and base-product behavior intact (`rete-update-v1` format) and
adds the brand binding checks on top:

- White-label builds embed the single white-label build setting through the
  build-time env `RETE_WHITE_LABEL_CONFIG` (`build.rs` copies the JSON to
  `OUT_DIR`; the client loads and validates it with
  `rete-entitlement::parse_white_label_config_json`). The existing
  `RETE_UPDATE_PUBLIC_KEY` must be that brand's registered P-256 update
  public key. Missing or invalid embedded config or a key/config key-ID
  mismatch fails updates closed (`UpdateProblem::Manifest`).
- P-256 brand update key ID contract: first 16 bytes of SHA-256 over the raw
  uncompressed SEC1 public key point (`0x04 || x || y`, 65 bytes) carried by
  the SPKI key. It must equal `update_signing_key_id` in the build setting
  and `signing_key_id` in the signed manifest. The committed update fixture key
  derives `6f535f155cc4cf495af8e4cfd037e78b` (asserted by the Node signing
  tests). Key IDs use the same truncated SHA-256 rule as
  `BrandUpdateKey::new`, applied to the P-256 key bytes carried by the
  updater.
- Signed manifest schema extension: optional fields `brand_id`, `profile`,
  `channel` and `signing_key_id` inside the same P-256-signed payload
  (`format` is `rete-update-v1`). Branded artifacts must carry all
  four; base builds reject any manifest carrying them, so a branded artifact
  cannot install onto the base product. Base payload bytes are unchanged
  (the existing fixture and tests still verify byte-for-byte).
- White-label builds discover release assets from the config's
  `update_asset_name` template rendered with version and platform target,
  verify the envelope under the embedded brand key, then call
  `accept_brand_update` (the key-material-agnostic half shared with
  `BrandUpdateTrust::accept`). Cross-brand metadata, asset, profile, channel
  or signing key ID is rejected and maps to `UpdateProblem::Manifest`.
- The shared `.github/scripts/sign-update.mjs` emits the four brand fields and
  rendered asset names only when `RETE_WHITE_LABEL_CONFIG` is set; base
  output remains unchanged. Its CLI computes the same key ID from
  `RETE_UPDATE_PUBLIC_KEY` and rejects a build setting whose
  `update_signing_key_id` does not match before signing.
- Per-brand desktop release jobs are implemented in `.github/workflows/release.yml`
  (section 9): registry-driven Windows/macOS/Linux builds for the P3
  `full`/`controller` desktop scope, brand key variables/secrets and a
  brand-bound desktop manifest signed with `sign-update.mjs`. Remaining for
  white-label updates: brand signing key rotation implementation, actual brand
  config/key provisioning, and the product decision for brand release
  repository/tag/channel layout when several brands share one repository (the
  updater still reads one `Rete-update.json` per release; entries can target a
  distinct release repository). Accepted 2026-12-26 P3 sets the M4 target
  scope to desktop Windows/macOS/Linux `full`/`controller` first with mobile
  later; P7 records per-brand signing keys separated in release secrets with
  the manufacturer as custodian. No hosted service is required (P8 defers
  hosted issuance; M4 uses the local issuance tool plus manual/offline token
  distribution).

## 5. Issuance helper (local fixture tool)

`rete-entitlement` provides `TokenSigner` and the binary
`rete-entitlement-tool`:

```text
rete-entitlement-tool key-id --seed <64-hex>
rete-entitlement-tool sign --seed <64-hex> --target org|device \
    --target-id <32-hex> --issued <unix-sec> --expires <unix-sec> --out <path> \
    [--grant ui.branding]
rete-entitlement-tool verify --token <path> --now <unix-sec> \
    [--org-id <32-hex>] [--device-id <32-hex>] \
    --issuer <key-id-hex>:<pubkey-hex> [--issuer ...]
```

- The seed is a 32-byte Ed25519 seed supplied by the caller (for example
  generated with OS tooling); the tool derives the public key and key ID.
- `sign` always issues grant `ui.branding`; an optional `--grant` accepts
  only `ui.branding`.
- `verify` prints `entitlement: valid|expired|absent` and the reason for
  absent; it exits zero when verification completes, including absent
  verdicts, and non-zero on usage or IO errors. Each subcommand rejects
  unknown flags.
- This is a local fixture/issuance helper. Hosted issuance, accounts,
  payment and activation are not implemented. 2026-12-26 accepted decisions:
  hosted issuance is deferred (P8) with M4 using this local issuance tool plus
  manual/offline token distribution; the sales unit prioritizes organization
  (P1); T16 clone resistance uses organization tokens with optional device
  binding later and defers a strict M4 requirement (P10).

## 6. Design decisions log

- Canonical CBOR array (instead of a CBOR map or custom binary): reuses the
  frozen policy-bundle encoding rules, strict shortest-form rejection and
  existing pure-core CBOR decoder without adding dependencies.
- Signed body array header rewritten to 6 and domain-separated prefix
  (`rete-entitlement-v1 || 0x00 || u32 BE length`): matches the existing
  approval/policy signing convention, prevents cross-domain signature reuse.
- Explicit target type byte: prevents ambiguity between organization and
  device ID spaces; a type mismatch is target mismatch.
- Issuer key ID bound to public key by SHA-256 truncation: lets offline
  verifiers accept multiple trusted issuer keys (rotation) without a
  certificate chain, while rejecting a mistyped trust anchor.
- Target and signature checked before expiry: preserves the PRD distinction
  between "was valid and expired" (`entitlement_expired`) and "no valid
  token" (`entitlement_required`) for tampered or mismatched tokens.
- `now == expires` valid and `now == issued` valid: date-boundary convention
  consistent with policy bundle expiry (`now > expires` rejects).
- Next-validity `now < issued` maps to absent rather than a new fourth state
  because PRD-3 section 10 freezes exactly three decision inputs.
- Raster-only icon/logo extensions: an inline SVG can carry scripts, CSS or
  external image references, which conflicts with P8; raster formats keep
  the no-external-load and no-arbitrary-CSS/script rule load-enforceable.
- Strict JSON build setting with unknown-field rejection: enforces the
  single-source rule and prevents P8 attribution/warning overrides at load
  time instead of relying on UI discipline.
- Brand ID bound into bundle/application IDs, data path, service/device
  identifiers, update channel and asset template: implements the appendix F
  coexistence and update-isolation rules as validation errors.
- Default server is `host[:port]` (matching the base client `RETE_SERVER`
  authority format) rather than a URL with scheme; scheme/path/userinfo are
  rejected to avoid ambiguity with the relay certificate fingerprint settings.
- White-label update trust registry kept in pure core; the client updater
  keeps its real P-256 JSON signature envelope and supplies a key-material
  agnostic registered key ID to the shared binding checks.
- P-256 brand update key ID is SHA-256 over the raw uncompressed SEC1 point
  (first 16 bytes): mirrors the identity key-ID rule over actual key bytes,
  while Node and Rust derive it directly from the existing Base64 SPKI value
  without introducing a new key/certificate format.
- Manifest brand fields are optional and base builds reject any branded
  manifest: keeps existing base payload bytes and the shared fixture
  byte-identical, and prevents cross-installation from brand to base.
- White-label build setting is embedded at build time and validated at
  updater use; invalid config or key mismatch fails closed to
  `UpdateProblem::Manifest` without runtime files or network calls.
- Expiry hook dispatch takes the verdict and manifests directly instead of
  reading the registry: the M4 checker owns verification and passes the
  declarations it has loaded, keeping the no-cut effect adjacent to the
  invocations. Seed manifests are not modified in this slice so the frozen
  seed field values stay unchanged.
- Desktop client entitlement inputs are explicit runtime environment variables
  (token file path, local organization/device IDs, trusted issuer
  `key-id:public-key` entries) rather than baked-in keys or a fixed token
  path. Unset configuration preserves base behavior (absent, default theme,
  `entitlement_required`); malformed configuration logs and also falls back to
  the default theme. No network call exists.
- `appInfo` gains an `entitlement` object (`state`, `theme`, `fallbackReason`,
  `absentReason`, `defaultTheme`, and the three `cuts*` flags). Base web
  consoles emit the absent/default status because no local token check is
  wired there yet; white-label web consoles report the P2 build-licence
  `valid`/`branding` status. The client mirrors the three-state fallback in a
  pure view and exposes `data-entitlement-state`, `data-theme-selection` and
  `data-theme-fallback-reason` attributes without changing the existing
  light/dark preference path.

## 7. Decision statuses (2026-12-26 accepted where recorded; implementation separate)

Accepted decisions are recorded in `docs/prd/M2-decision-record.md`; acceptance
does not mean the corresponding implementation is done. Items not listed as
accepted remain open in PRD-rest chapter 20.

- Pricing and sales unit: **accepted P1** — organization-unit first, including
  white-label builds; detailed pricing remains a product document item.
- Whether a white-label build keeps its brand without a token: **accepted P2**
  — yes, embedded brand settings as a build licence with no runtime token.
- Product-token clone resistance / anti-sharing (T16): **accepted P10** —
  organization token with optional device binding later; a strict clone
  resistance requirement is deferred from M4.
- Code-signing certificate owner: **accepted P4** — manufacturer owner, with
  customer-branded signing allowed; key material stays out of repo/docs.
- App store registration account owner: **accepted P5** — manufacturer default
  with a white-label customer account option.
- Supported platform scope for `ui.branding` and white-label builds: **accepted
  P3** — desktop Windows/macOS/Linux `full`/`controller` first, mobile later;
  existing W4/W14 mobile/web plan wiring remains.
- Security update support period and post-contract handling: **accepted P6** —
  minimum support period plus one-major update-channel and signing-key
  revocation procedure; exact period/contract wording remains in contract and
  release operations docs.
- Brand update signing key custody and storage procedure (T28): **accepted P7**
  — per-brand signing keys separated in release secrets with the manufacturer
  as custodian; key material is not committed.
- Hosted issuance/payment/activation service and account flow: **accepted P8**
  — hosted issuance deferred; M4 uses the local issuance tool
  (`rete-entitlement-tool`) plus manual/offline token file distribution.
  Hosted service is not implemented or claimed built.
- `lifecycle_hooks` `OnEntitlementExpire` dispatch (PRD-1 consumer-free field
  table assigns its first consumer to the M4 product checker): **implemented
  (2026-12-27)** — the seed `ui.branding` manifest declares
  `[OnEntitlementExpire]`, the pure-core dispatch interface and tests exist,
  and the desktop client has a production runtime consumer
  (`EntitlementDispatcher` + transition tracker) invoked on `appInfo`
  evaluation and a startup/60-second monitor. The 2026-12-26 M1 lifecycle
  decision D7 still covers M1 `OnEnable`/`OnDisable`/`OnPolicyDeny` seed timing
  only; M1 seed hook declarations remain owned by M2-03.
- Client integration for M4 acceptance: the desktop and web `appInfo`
  payloads source the product display name, fixed manufacturer, MIT
  copyright/notice and actual identifiers from `AppInfo::base` (or the
  white-label build setting on desktop), and the about screen always renders
  attribution and identifiers; the desktop client loads an optional offline
  token file and exposes entitlement state plus the default-theme fallback
  reason in `appInfo` and the `ui.branding` settings row; the desktop P-256
  updater enforces brand/profile/channel/key-id and asset trust for embedded
  white-label build settings (base builds unchanged). Accepted P8 fixes the
  distribution method (local tool, manual/offline token files). The 2026-12-27
  slice implements the shipping entitlement configuration source (section 8),
  the branded-palette expiry/missing-token policy (section 8), the white-label
  web-console build-licence status (`valid`/`branding` instead of
  `absent`/`default` for white-label plans) and per-brand desktop release jobs
  (section 9). Actual production trusted issuer keys, organization IDs, brand
  config files and brand key secrets are external provisioning inputs and are
  not committed; the base web console still has no local token check wired and
  emits the base `absent`/`default` status.
- The app-info screen shows `brandId`/`defaultServer` when the desktop
  white-label build wiring supplies them; base builds emit both as `null`.
  Base `appInfo` and base web console emit `entitlement.state = "absent"` with
  the default theme and `entitlement_required` until a token check is
  configured; white-label builds emit `state = "valid"`, `theme = "branding"`
  (P2 build licence) and no fallback reason.
- The committed fixture corpus is limited to `white-label-acme.json` (with
  local fixture assets under `fixtures/assets/brand/`) and the token tests
  generated from fixed seeds; a frozen product-token fixture corpus file
  format remains open (PRD-3 format table note).

## 8. Shipping entitlement configuration and branded palette policy (2026-12-27)

- New adapter module `crates/rete-entitlement/src/entitlement_config.rs` loads
  one strict shipping JSON document (64 KiB limit, unknown fields rejected at
  every level):
  - `schema_version`: must be `1`;
  - `trusted_issuers`: array of `{key_id, public_key}` entries (32/64 hex);
    each key ID must equal the SHA-256-derived key ID of its Ed25519 public
    key and duplicate key IDs are rejected;
  - `organization_id` / `device_id`: optional 32-hex local identifiers;
  - `token_file`: optional token path (relative paths resolve against the
    config file directory; when omitted the client uses
    `entitlement-token.cbor` next to the config);
  - `brand_theme`: optional `{light, dark}` palettes using the same
    `#RRGGBB` validation as the white-label theme.
- Desktop resolution: `RETE_ENTITLEMENT_CONFIG` selects an explicit config
  file; otherwise the client looks for `entitlement.json` next to `config.toml`
  in the app config directory. Individual `RETE_ENTITLEMENT_*` environment
  variables override the corresponding config fields (explicit `TOKEN_FILE`,
  `ORG_ID`, `DEVICE_ID`, `ISSUERS`; issuer env replaces the file list). An
  explicit config path that is missing or invalid fails closed to the default
  theme with a logged warning. This is repo-side provisioning only: committing
  or distributing the real issuer public key(s), organization IDs and token
  files remains an external product/operations input (P8 manual/offline
  distribution).
- Branded palette policy (`client/src/lib/branding.ts`, `theme.ts`):
  - white-label builds (embedded branding, P2 build licence) always apply the
    embedded palette regardless of a missing/expired token;
  - base builds apply the shipping-config `brand_theme` (delivered as
    `appInfo.brandTheme`) only while the product-token verdict is `valid`;
  - absent/expired verdicts remove every previously applied brand CSS custom
    property so the default theme palette is restored, without touching the
    user's light/dark preference, sessions, connections or other modules;
  - the desktop UI re-reads `appInfo` every 60 seconds so a token expiry or
    missing-token transition while the app is open updates the palette and the
    `ui.branding` settings status without reloading;
  - white-label desktop builds report `valid`/`branding` build-licence status
    in `appInfo.entitlement`; the web console reports the same status for
    white-label plans and keeps `absent`/`default` for base builds.
  - The desktop client reports the shipping-config palette in
    `appInfo.brandTheme` even when the verdict is absent/expired (so the UI
    can decide); only the pure client policy chooses whether to apply it.
    `appInfo` adds the optional `brandTheme` field; `entitlement` remains the
    three-state verdict/fallback object.

## 9. Per-brand desktop release workflow (2026-12-27)

- `.github/workflows/release.yml` adds registry-driven white-label jobs for
  the P3 desktop-first scope (Windows/macOS/Linux, profiles `full` and
  `controller`; mobile later):
  - `prepare` reads the repository variable `RETE_WHITE_LABEL_BRANDS` (JSON
    array of config paths or `{config, repository?, root?}` entries), validates
    the single white-label build settings through
    `.github/scripts/white-label-release.mjs` (strict schema, P3 profile
    allowlist, `{stable|prerelease}-{brand}-{profile}` channel and update
    template) and emits per-platform matrices;
  - per-brand jobs build the desktop installers with
    `RETE_WHITE_LABEL_CONFIG`/`RETE_WHITE_LABEL_ROOT` and the brand's update
    public key variable (`RETE_WHITE_LABEL_UPDATE_PUBLIC_KEY_<BRAND_KEY>`) and
    collect assets using the rendered template;
  - the publish job downloads that brand/profile's desktop artifacts, signs a
    brand-bound `Rete-update.json` with `RETE_WHITE_LABEL_DESKTOP_ONLY=1`
    (manifest covers the five desktop targets; base manifests are unchanged)
    using `RETE_WHITE_LABEL_UPDATE_PRIVATE_KEY_<BRAND_KEY>` (P7 secret naming)
    and uploads assets to the configured release repository/tag.
  - `<BRAND_KEY>` is the uppercase brand ID with non-alphanumeric characters
    replaced by `_`. Optional `RETE_WHITE_LABEL_RELEASE_TOKEN` supplies
    cross-repository publishing credentials; key material stays out of the
    repository and docs.
- Open product/ops items recorded here rather than invented: actual brand
  config files and key material; brand signing key rotation procedure; target
  release repository/tag/channel layout when multiple brands would share one
  release (each brand entry can name its own release repository because the
  updater reads one canonical `Rete-update.json` per release). No hosted
  issuance/payment/account service is added (P8 deferred).
- Still open outside this slice: installer icon/NSIS/registry polish,
  mobile/web white-label branding beyond the existing plan wiring, base web
  console token check, hosted issuance/account flow and PRD-rest chapter 20
  product decisions.
