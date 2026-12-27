//! Optional offline `ui.branding` product entitlement state for the desktop client.
//!
//! The client never phones home: it reads one optional local token file and
//! verifies it against caller-supplied trusted issuer keys and local
//! organization/device identifiers (PRD-3 section 10). Missing configuration or
//! missing/invalid token files keep the base behavior: `Absent` with the
//! default theme and `entitlement_required`; an expired valid token maps to
//! `Expired` with the default theme and `entitlement_expired`. Rejected
//! entitlements only select the default theme; they never cut sessions,
//! connections or other modules.
//!
//! Token distribution and trusted issuer provisioning are still unresolved
//! product decisions (PRD-rest chapter 20). For this slice they are explicit
//! configuration inputs read from the environment at runtime:
//!
//! * `RETE_ENTITLEMENT_TOKEN_FILE`: optional path to the raw canonical
//!   CBOR token file (maximum 4 KiB);
//! * `RETE_ENTITLEMENT_ORG_ID`: optional 32-hex-character local
//!   organization ID used to match organization-targeted tokens;
//! * `RETE_ENTITLEMENT_DEVICE_ID`: optional 32-hex-character local device
//!   ID used to match device-targeted tokens;
//! * `RETE_ENTITLEMENT_ISSUERS`: optional comma-separated trusted issuer
//!   entries, each `<key-id-hex>:<public-key-hex>` (32 and 64 hex characters).
//!
//! An organization- or device-targeted token can only verify when the
//! corresponding local identifier is configured; without trusted issuers a
//! present token maps to `Absent(UnknownIssuer)`. How a build embeds or
//! distributes the token path, issuer keys and organization/device identifiers
//! remains open and must not be hard-coded here.

use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rete_entitlement::token_file::verify_token_file;
use rete_entitlement::{ENTITLEMENT_CONFIG_FILENAME, hex, load_entitlement_config};
use rete_module::decision::EntitlementState;
use rete_module::entitlement::{
    AbsentReason, EntitlementHookDispatch, EntitlementVerdict, EntitlementVerifyContext,
    HookInvocation, ThemeBundle, ThemeFallback, ThemePalette, ThemeSelection, TrustedIssuer,
    dispatch_entitlement_expire, resolve_theme_fallback,
};
use rete_module::identity::{DeviceId, KeyId, OrgId, PublicKey};
use rete_module::manifest::ModuleManifest;
#[cfg(not(feature = "test-no-terminal"))]
use rete_module::manifest::seeds::seed_manifests;
use rete_module::reason::ReasonCode;
use serde::Serialize;
use tracing::{info, warn};

/// Environment input: optional path to a shipping entitlement JSON config.
pub const ENV_CONFIG_FILE: &str = "RETE_ENTITLEMENT_CONFIG";
/// Environment input: optional path to a raw canonical CBOR token file.
pub const ENV_TOKEN_FILE: &str = "RETE_ENTITLEMENT_TOKEN_FILE";
/// Environment input: optional 32-hex-character local organization ID.
pub const ENV_ORG_ID: &str = "RETE_ENTITLEMENT_ORG_ID";
/// Environment input: optional 32-hex-character local device ID.
pub const ENV_DEVICE_ID: &str = "RETE_ENTITLEMENT_DEVICE_ID";
/// Environment input: comma-separated `<key-id>:<public-key>` trust anchors.
pub const ENV_ISSUERS: &str = "RETE_ENTITLEMENT_ISSUERS";

/// Configuration error for the environment-provided entitlement inputs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigError(String);

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Explicit local inputs for the optional offline entitlement check.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EntitlementConfig {
    /// Raw canonical CBOR token file, or `None` when no token is configured.
    pub token_file: Option<PathBuf>,
    /// Local organization ID used to match organization-targeted tokens.
    pub org_id: Option<OrgId>,
    /// Local device ID used to match device-targeted tokens.
    pub device_id: Option<DeviceId>,
    /// Trusted issuer entries (key ID and Ed25519 public key).
    pub trusted_issuers: Vec<TrustedIssuer>,
    /// Optional branded palette unlocked only by a valid product token.
    pub brand_theme: Option<ThemeBundle>,
}

impl EntitlementConfig {
    /// Builds a configuration from an explicit key lookup (environment only).
    ///
    /// Empty and whitespace-only values are treated as absent. Malformed
    /// identifiers, issuer entries or config files are reported as
    /// configuration errors.
    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        Self::from_lookup_with_default(lookup, None)
    }

    /// Builds a configuration from the environment lookup plus an optional
    /// shipping configuration file used when `RETE_ENTITLEMENT_CONFIG` is not
    /// set. Explicit `RETE_ENTITLEMENT_*` values override the file fields.
    pub fn from_lookup_with_default<F>(
        lookup: F,
        default_config_file: Option<&Path>,
    ) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let value = |key: &str| {
            lookup(key)
                .map(|raw| raw.trim().to_owned())
                .filter(|trimmed| !trimmed.is_empty())
        };

        let explicit_config = value(ENV_CONFIG_FILE).map(PathBuf::from);
        let config_path = match explicit_config.as_deref() {
            Some(path) => Some(path.to_path_buf()),
            None => default_config_file
                .filter(|path| path.exists())
                .map(Path::to_path_buf),
        };
        let mut token_file = None;
        let mut org_id = None;
        let mut device_id = None;
        let mut trusted_issuers = Vec::new();
        let mut brand_theme = None;
        if let Some(path) = config_path.as_deref() {
            let file = load_entitlement_config(path)
                .map_err(|error| ConfigError::new(format!("{}: {error}", path.display())))?;
            let config_dir = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            token_file = Some(file.resolve_token_file(config_dir));
            org_id = file.organization_id;
            device_id = file.device_id;
            trusted_issuers = file.trusted_issuers;
            brand_theme = file.brand_theme;
        }

        if let Some(raw) = value(ENV_TOKEN_FILE) {
            token_file = Some(PathBuf::from(raw));
        }
        if let Some(raw) = value(ENV_ORG_ID) {
            org_id = Some(OrgId::from_bytes(hex::decode_fixed::<16>(&raw).ok_or_else(
                || ConfigError::new(format!("{ENV_ORG_ID} must be 32 hex characters")),
            )?));
        }
        if let Some(raw) = value(ENV_DEVICE_ID) {
            device_id = Some(DeviceId::from_bytes(
                hex::decode_fixed::<16>(&raw).ok_or_else(|| {
                    ConfigError::new(format!("{ENV_DEVICE_ID} must be 32 hex characters"))
                })?,
            ));
        }
        if let Some(raw) = value(ENV_ISSUERS) {
            trusted_issuers = parse_trusted_issuers(&raw)?;
        }
        Ok(Self {
            token_file,
            org_id,
            device_id,
            trusted_issuers,
            brand_theme,
        })
    }

    /// Reads the documented configuration inputs from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_env_with_default(None)
    }

    /// Reads the process environment with an optional shipping configuration
    /// file fallback (`RETE_ENTITLEMENT_CONFIG` still wins when set).
    pub fn from_env_with_default(
        default_config_file: Option<&Path>,
    ) -> Result<Self, ConfigError> {
        Self::from_lookup_with_default(
            |key| {
                let suffix = key.strip_prefix("RETE_").unwrap_or(key);
                crate::env_compat::var(suffix).ok()
            },
            default_config_file,
        )
    }
}

fn parse_trusted_issuers(raw: &str) -> Result<Vec<TrustedIssuer>, ConfigError> {
    let mut issuers = Vec::new();
    for entry in raw.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            return Err(ConfigError::new(format!(
                "{ENV_ISSUERS} contains an empty entry"
            )));
        }
        let (key_id_hex, public_key_hex) = entry.split_once(':').ok_or_else(|| {
            ConfigError::new(format!(
                "{ENV_ISSUERS} entry must be <key-id>:<public-key>, got {entry}"
            ))
        })?;
        let key_id =
            KeyId::from_bytes(hex::decode_fixed::<16>(key_id_hex.trim()).ok_or_else(|| {
                ConfigError::new(format!(
                    "{ENV_ISSUERS} issuer key id must be 32 hex characters"
                ))
            })?);
        let public_key = PublicKey::from_bytes(
            hex::decode_fixed::<32>(public_key_hex.trim()).ok_or_else(|| {
                ConfigError::new(format!(
                    "{ENV_ISSUERS} issuer public key must be 64 hex characters"
                ))
            })?,
        );
        issuers.push(TrustedIssuer::from_parts(key_id, public_key));
    }
    Ok(issuers)
}

/// Entitlement state exposed through `appInfo` and the UI.
///
/// Field names are camelCase on the wire. `state` is `valid`, `absent` or
/// `expired`; `theme` is `branding` or `default`; `fallbackReason` is the
/// PRD reason code (`entitlement_required` / `entitlement_expired`) when the
/// default theme is selected. The `cuts*` flags are always `false` (PRD-3
/// section 10).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitlementStatus {
    /// Three-state decision input: `valid`, `absent` or `expired`.
    pub state: &'static str,
    /// Selected theme: `branding` when valid, otherwise `default`.
    pub theme: &'static str,
    /// Reason code for default-theme fallback, or `None` while valid.
    pub fallback_reason: Option<&'static str>,
    /// Offline absent reason (`no_token`, `invalid_token`, ...), when absent.
    pub absent_reason: Option<&'static str>,
    /// `true` when the app uses the base/default theme.
    pub default_theme: bool,
    /// Sessions are never cut by an entitlement result.
    pub cuts_session: bool,
    /// Connections are never cut by an entitlement result.
    pub cuts_connection: bool,
    /// Other modules are never cut by an entitlement result.
    pub cuts_other_modules: bool,
}

impl EntitlementStatus {
    /// Base behavior before any token is configured: absent, default theme,
    /// `entitlement_required`, never cutting sessions or connections.
    pub fn absent_default() -> Self {
        Self::from_verdict(&EntitlementVerdict::Absent(AbsentReason::NoToken))
    }

    /// Maps an offline verdict to the app-info/UI status using the frozen M4
    /// theme fallback rules.
    pub fn from_verdict(verdict: &EntitlementVerdict) -> Self {
        let fallback: ThemeFallback = resolve_theme_fallback(verdict.state());
        Self {
            state: match verdict.state() {
                EntitlementState::Valid => "valid",
                EntitlementState::Absent => "absent",
                EntitlementState::Expired => "expired",
            },
            theme: match fallback.selection {
                ThemeSelection::Branding => "branding",
                ThemeSelection::Default => "default",
            },
            fallback_reason: fallback.reason.map(ReasonCode::name),
            absent_reason: verdict.absent_reason().map(AbsentReason::as_str),
            default_theme: fallback.effect.default_theme,
            cuts_session: fallback.effect.cuts_session,
            cuts_connection: fallback.effect.cuts_connection,
            cuts_other_modules: fallback.effect.cuts_other_modules,
        }
    }
}

impl EntitlementStatus {
    /// White-label build status (P2 build licence): brand settings apply
    /// without a runtime token check and never cut sessions or connections.
    pub fn valid_build_license() -> Self {
        Self {
            state: "valid",
            theme: "branding",
            fallback_reason: None,
            absent_reason: None,
            default_theme: false,
            cuts_session: false,
            cuts_connection: false,
            cuts_other_modules: false,
        }
    }
}

/// One theme palette serialized to the frontend (`#RRGGBB` values).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePaletteStatus {
    /// Primary accent color.
    pub accent: String,
    /// App background color.
    pub background: String,
    /// Primary foreground text color.
    pub foreground: String,
    /// Surface/panel color.
    pub surface: String,
    /// Foreground color on accent surfaces.
    pub on_accent: String,
    /// Danger/error accent color.
    pub danger: String,
}

impl ThemePaletteStatus {
    fn from_palette(palette: &ThemePalette) -> Self {
        Self {
            accent: palette.accent.clone(),
            background: palette.background.clone(),
            foreground: palette.foreground.clone(),
            surface: palette.surface.clone(),
            on_accent: palette.on_accent.clone(),
            danger: palette.danger.clone(),
        }
    }
}

/// Light/dark branded palette from the shipping entitlement config.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrandThemeStatus {
    /// Light palette.
    pub light: ThemePaletteStatus,
    /// Dark palette.
    pub dark: ThemePaletteStatus,
}

impl BrandThemeStatus {
    /// Converts the validated core theme bundle to its app-info wire shape.
    pub fn from_bundle(bundle: &ThemeBundle) -> Self {
        Self {
            light: ThemePaletteStatus::from_palette(&bundle.light),
            dark: ThemePaletteStatus::from_palette(&bundle.dark),
        }
    }
}

/// Computed entitlement status and optional shipping brand palette.
pub(crate) struct EntitlementSnapshot {
    pub status: EntitlementStatus,
    pub brand_theme: Option<BrandThemeStatus>,
}

/// Evaluates the optional offline token using `now` as the current Unix time.
///
/// No network access happens here. A missing token file path maps to
/// `Absent(NoToken)`. An unreadable token file (permission error, non-regular
/// file) is logged and also maps to `Absent(NoToken)` so a token problem can
/// only select the default theme and never blocks startup.
pub fn evaluate_entitlement(config: &EntitlementConfig, now: u64) -> EntitlementVerdict {
    let Some(path) = config.token_file.as_deref() else {
        return EntitlementVerdict::Absent(AbsentReason::NoToken);
    };
    let context = EntitlementVerifyContext::new(now, config.org_id, config.device_id);
    match verify_token_file(path, &context, &config.trusted_issuers) {
        Ok(verdict) => verdict,
        Err(error) => {
            warn!(path = %path.display(), %error, "can't read product token file");
            EntitlementVerdict::Absent(AbsentReason::NoToken)
        }
    }
}

/// Receives `OnEntitlementExpire` lifecycle hook invocations from the M4
/// product checker.
pub(crate) trait EntitlementHookSink: Send + Sync {
    /// Handles one hook invocation.
    fn invoked(&self, invocation: &HookInvocation);
}

struct LogSink;

impl EntitlementHookSink for LogSink {
    fn invoked(&self, invocation: &HookInvocation) {
        info!(
            module = invocation.module.as_str(),
            hook = ?invocation.hook,
            "entitlement hook invoke"
        );
    }
}

/// Host-side consumer for M4 `OnEntitlementExpire` hook dispatch.
///
/// The pure mapping lives in `rete_module::entitlement::hooks`. This runner
/// owns the seed manifests whose `lifecycle_hooks` are read and delivers the
/// resulting invocations to a sink with the same panic isolation as the M1
/// host lifecycle dispatcher. Hook dispatch is an observer of the expiry
/// transition and never cuts sessions, connections or other modules.
pub(crate) struct EntitlementDispatcher {
    manifests: Vec<ModuleManifest>,
    sink: Arc<dyn EntitlementHookSink>,
}

impl EntitlementDispatcher {
    /// Creates a dispatcher reading `manifests` and delivering invocations to
    /// `sink`.
    pub(crate) fn new(manifests: Vec<ModuleManifest>, sink: Arc<dyn EntitlementHookSink>) -> Self {
        Self { manifests, sink }
    }

    /// Production dispatcher: frozen seed manifests and a logging sink.
    ///
    /// `test-no-terminal` builds omit the full seed table for the same reason
    /// as the M1 host dispatcher (terminal manifest strings stay out of the
    /// excluded build).
    pub(crate) fn default_host() -> Self {
        #[cfg(feature = "test-no-terminal")]
        let manifests = Vec::new();
        #[cfg(not(feature = "test-no-terminal"))]
        let manifests = seed_manifests();
        Self::new(manifests, Arc::new(LogSink))
    }

    /// Maps `verdict` to `OnEntitlementExpire` invocations and delivers them.
    pub(crate) fn dispatch_expire(
        &self,
        verdict: &EntitlementVerdict,
    ) -> EntitlementHookDispatch {
        let dispatch = dispatch_entitlement_expire(verdict, &self.manifests);
        for invocation in &dispatch.invocations {
            if catch_unwind(AssertUnwindSafe(|| self.sink.invoked(invocation))).is_err() {
                warn!(
                    module = invocation.module.as_str(),
                    hook = ?invocation.hook,
                    "entitlement hook sink panicked; continuing"
                );
            }
        }
        dispatch
    }
}

/// Process-wide production entitlement hook dispatcher.
pub(crate) fn host_dispatcher() -> Arc<EntitlementDispatcher> {
    static HOST: LazyLock<Arc<EntitlementDispatcher>> =
        LazyLock::new(|| Arc::new(EntitlementDispatcher::default_host()));
    HOST.clone()
}

/// Tracks the last observed entitlement state so hook dispatch fires once per
/// transition into `Expired` (the pure dispatch function carries no previous
/// state).
#[derive(Default)]
pub(crate) struct EntitlementExpiryTracker {
    last: Mutex<Option<EntitlementState>>,
}

impl EntitlementExpiryTracker {
    /// Returns `true` when `state` is `Expired` and the previous observed state
    /// was not `Expired`.
    pub(crate) fn observe(&self, state: EntitlementState) -> bool {
        let mut last = self.last.lock().unwrap();
        let became_expired = state == EntitlementState::Expired && *last != Some(EntitlementState::Expired);
        *last = Some(state);
        became_expired
    }
}

/// Dispatches `OnEntitlementExpire` once when `verdict` becomes expired.
pub(crate) fn observe_verdict(
    verdict: &EntitlementVerdict,
    tracker: &EntitlementExpiryTracker,
    dispatcher: &EntitlementDispatcher,
) -> Option<EntitlementHookDispatch> {
    tracker
        .observe(verdict.state())
        .then(|| dispatcher.dispatch_expire(verdict))
}

fn default_config_path() -> Option<PathBuf> {
    crate::config::path().and_then(|path| {
        path.parent()
            .map(|dir| dir.join(ENTITLEMENT_CONFIG_FILENAME))
    })
}

fn dispatch_production_expiry(verdict: &EntitlementVerdict) {
    static TRACKER: LazyLock<EntitlementExpiryTracker> =
        LazyLock::new(EntitlementExpiryTracker::default);
    let _ = observe_verdict(verdict, &TRACKER, &host_dispatcher());
}

/// Production entitlement snapshot from the shipping config/env and current
/// Unix time.
///
/// This is the production consumer of `OnEntitlementExpire`: when a base
/// build's verdict transitions into `Expired`, the seed manifest hook
/// invocations are dispatched to the host sink once. White-label builds have
/// no runtime token check (P2) and report the build-licence status.
pub(crate) fn current_snapshot() -> EntitlementSnapshot {
    if crate::build_info::WHITE_LABEL_BUILD {
        return EntitlementSnapshot {
            status: EntitlementStatus::valid_build_license(),
            brand_theme: None,
        };
    }
    let config = match EntitlementConfig::from_env_with_default(default_config_path().as_deref()) {
        Ok(config) => config,
        Err(error) => {
            warn!(%error, "invalid product entitlement configuration; using the default theme");
            EntitlementConfig::default()
        }
    };
    let verdict = evaluate_entitlement(&config, unix_now());
    dispatch_production_expiry(&verdict);
    EntitlementSnapshot {
        status: EntitlementStatus::from_verdict(&verdict),
        brand_theme: config.brand_theme.as_ref().map(BrandThemeStatus::from_bundle),
    }
}

/// Status for the current process environment, shipping config and Unix time.
pub fn current_status() -> EntitlementStatus {
    current_snapshot().status
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};

    use rete_entitlement::TokenSigner;
    use rete_module::entitlement::TokenTarget;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let id = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "rete-client-entitlement-{}-{name}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn org_id() -> OrgId {
        OrgId::from_bytes([0xaa; 16])
    }

    fn device_id() -> DeviceId {
        DeviceId::from_bytes([0xbb; 16])
    }

    fn signer() -> TokenSigner {
        TokenSigner::from_seed([0x42; 32])
    }

    fn hex32(bytes: [u8; 16]) -> String {
        hex::encode(&bytes)
    }

    fn issuer_env(issuer: &TrustedIssuer) -> String {
        format!(
            "{}:{}",
            hex::encode(issuer.key_id.as_bytes()),
            hex::encode(issuer.public_key.as_bytes())
        )
    }

    fn lookup(pairs: &[(&str, String)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: BTreeMap<String, String> = pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    fn token_config(path: &Path, issuer: &TrustedIssuer) -> EntitlementConfig {
        EntitlementConfig::from_lookup(lookup(&[
            (ENV_TOKEN_FILE, path.display().to_string()),
            (ENV_ORG_ID, hex32([0xaa; 16])),
            (ENV_ISSUERS, issuer_env(issuer)),
        ]))
        .unwrap()
    }

    #[test]
    fn config_inputs_are_optional_and_strictly_parsed() {
        let empty = EntitlementConfig::from_lookup(|_| None).unwrap();
        assert_eq!(empty, EntitlementConfig::default());
        assert_eq!(
            EntitlementStatus::from_verdict(&evaluate_entitlement(&empty, 1_000)),
            EntitlementStatus {
                state: "absent",
                theme: "default",
                fallback_reason: Some("entitlement_required"),
                absent_reason: Some("no_token"),
                default_theme: true,
                cuts_session: false,
                cuts_connection: false,
                cuts_other_modules: false,
            }
        );

        let whitespace = EntitlementConfig::from_lookup(lookup(&[
            (ENV_TOKEN_FILE, "   ".to_owned()),
            (ENV_ORG_ID, "".to_owned()),
            (ENV_ISSUERS, " \n ".to_owned()),
        ]))
        .unwrap();
        assert_eq!(whitespace, EntitlementConfig::default());

        let issuer = signer().trusted_issuer();
        let parsed = EntitlementConfig::from_lookup(lookup(&[
            (ENV_TOKEN_FILE, "/tmp/product-token.cbor".to_owned()),
            (ENV_ORG_ID, hex32([0xaa; 16])),
            (ENV_DEVICE_ID, hex32([0xbb; 16])),
            (
                ENV_ISSUERS,
                format!("{}, {}", issuer_env(&issuer), issuer_env(&issuer)),
            ),
        ]))
        .unwrap();
        assert_eq!(
            parsed.token_file,
            Some(PathBuf::from("/tmp/product-token.cbor"))
        );
        assert_eq!(parsed.org_id, Some(org_id()));
        assert_eq!(parsed.device_id, Some(device_id()));
        assert_eq!(parsed.trusted_issuers, vec![issuer.clone(), issuer]);

        let empty_issuer_entry = format!(
            "{},{}",
            issuer_env(&signer().trusted_issuer()),
            issuer_env(&signer().trusted_issuer())
        );
        let invalid_cases: Vec<(&str, Vec<(&str, String)>)> = vec![
            (ENV_ORG_ID, vec![(ENV_ORG_ID, "xyz".to_owned())]),
            (ENV_DEVICE_ID, vec![(ENV_DEVICE_ID, "0011".to_owned())]),
            (ENV_ISSUERS, vec![(ENV_ISSUERS, "not-an-issuer".to_owned())]),
            (ENV_ISSUERS, vec![(ENV_ISSUERS, "00:11".to_owned())]),
            (
                ENV_ISSUERS,
                vec![(ENV_ISSUERS, format!("{empty_issuer_entry},"))],
            ),
        ];
        for (key, pairs) in invalid_cases {
            let error = EntitlementConfig::from_lookup(lookup(&pairs)).unwrap_err();
            assert!(
                error.to_string().contains(key),
                "unexpected error for {key}: {error}"
            );
        }
    }

    #[test]
    fn offline_token_maps_valid_expired_and_absent_states() {
        let temp = TempDir::new("states");
        let signer = signer();
        let issuer = signer.trusted_issuer();
        let path = temp.path("token.cbor");
        let config = token_config(&path, &issuer);

        // No file yet: base default theme.
        assert_eq!(
            evaluate_entitlement(&config, 1_000),
            EntitlementVerdict::Absent(AbsentReason::NoToken)
        );

        // Valid organization token.
        let valid = signer
            .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_100)
            .unwrap();
        fs::write(&path, valid.to_cbor()).unwrap();
        let verdict = evaluate_entitlement(&config, 1_000);
        let status = EntitlementStatus::from_verdict(&verdict);
        assert_eq!(status.state, "valid");
        assert_eq!(status.theme, "branding");
        assert_eq!(status.fallback_reason, None);
        assert_eq!(status.absent_reason, None);
        assert!(!status.default_theme);
        assert!(!status.cuts_session && !status.cuts_connection && !status.cuts_other_modules);

        // Expired token: default theme with entitlement_expired, no cuts.
        let verdict = evaluate_entitlement(&config, 1_101);
        let status = EntitlementStatus::from_verdict(&verdict);
        assert_eq!(status.state, "expired");
        assert_eq!(status.theme, "default");
        assert_eq!(status.fallback_reason, Some("entitlement_expired"));
        assert_eq!(status.absent_reason, None);
        assert!(status.default_theme);
        assert!(!status.cuts_session && !status.cuts_connection && !status.cuts_other_modules);

        // Wrong target remains absent with the required reason.
        let wrong = signer
            .issue_ui_branding(TokenTarget::Org(OrgId::from_bytes([0xcc; 16])), 900, 1_100)
            .unwrap();
        fs::write(&path, wrong.to_cbor()).unwrap();
        let status = EntitlementStatus::from_verdict(&evaluate_entitlement(&config, 1_000));
        assert_eq!(status.state, "absent");
        assert_eq!(status.theme, "default");
        assert_eq!(status.fallback_reason, Some("entitlement_required"));
        assert_eq!(status.absent_reason, Some("target_mismatch"));
        assert!(status.default_theme);

        // Malformed token file.
        fs::write(&path, [0x00, 0x01, 0x02]).unwrap();
        let status = EntitlementStatus::from_verdict(&evaluate_entitlement(&config, 1_000));
        assert_eq!(status.state, "absent");
        assert_eq!(status.absent_reason, Some("invalid_token"));
        assert_eq!(status.fallback_reason, Some("entitlement_required"));

        // Missing trusted issuers: present token cannot be trusted.
        let no_issuers = EntitlementConfig::from_lookup(lookup(&[
            (ENV_TOKEN_FILE, path.display().to_string()),
            (ENV_ORG_ID, hex32([0xaa; 16])),
        ]))
        .unwrap();
        fs::write(&path, valid.to_cbor()).unwrap();
        let status = EntitlementStatus::from_verdict(&evaluate_entitlement(&no_issuers, 1_000));
        assert_eq!(status.state, "absent");
        assert_eq!(status.absent_reason, Some("unknown_issuer"));

        // A directory at the token path is unreadable and still falls back.
        let directory = temp.path("token-dir");
        fs::create_dir_all(&directory).unwrap();
        let dir_config = token_config(&directory, &issuer);
        let status = EntitlementStatus::from_verdict(&evaluate_entitlement(&dir_config, 1_000));
        assert_eq!(status.state, "absent");
        assert_eq!(status.absent_reason, Some("no_token"));
    }

    #[test]
    fn env_inputs_read_rete_variables() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap();
        let keys = [
            ENV_TOKEN_FILE,
            ENV_ORG_ID,
            ENV_DEVICE_ID,
            ENV_ISSUERS,
        ];
        let clear = || {
            for key in keys {
                // SAFETY: guarded by ENV_LOCK and each test only touches these keys.
                unsafe { std::env::remove_var(key) };
            }
        };
        clear();

        // unset
        assert_eq!(EntitlementConfig::from_env().unwrap().token_file, None);

        // set
        // SAFETY: guarded by ENV_LOCK.
        unsafe { std::env::set_var(ENV_TOKEN_FILE, "/tmp/token.cbor") };
        assert_eq!(
            EntitlementConfig::from_env().unwrap().token_file,
            Some(PathBuf::from("/tmp/token.cbor"))
        );

        clear();
    }

    struct RecordingSink(Mutex<Vec<HookInvocation>>);

    impl RecordingSink {
        fn take(&self) -> Vec<HookInvocation> {
            std::mem::take(&mut *self.0.lock().unwrap())
        }
    }

    impl EntitlementHookSink for RecordingSink {
        fn invoked(&self, invocation: &HookInvocation) {
            self.0.lock().unwrap().push(invocation.clone());
        }
    }

    #[test]
    fn expired_verdict_dispatches_seed_on_entitlement_expire_hook_once() {
        let temp = TempDir::new("expiry-hook");
        let signer = signer();
        let issuer = signer.trusted_issuer();
        let path = temp.path("token.cbor");
        let config = token_config(&path, &issuer);
        let valid = signer
            .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_100)
            .unwrap();
        fs::write(&path, valid.to_cbor()).unwrap();

        let sink = Arc::new(RecordingSink(Mutex::new(Vec::new())));
        let dispatcher = EntitlementDispatcher::new(
            rete_module::manifest::seeds::seed_manifests(),
            sink.clone(),
        );
        let tracker = EntitlementExpiryTracker::default();

        // First observation of an expired verdict dispatches once.
        let expired = evaluate_entitlement(&config, 1_101);
        let dispatch = observe_verdict(&expired, &tracker, &dispatcher).unwrap();
        assert_eq!(dispatch.invocations.len(), 1);
        assert_eq!(dispatch.invocations[0].module.as_str(), "ui.branding");
        assert_eq!(
            dispatch.invocations[0].hook,
            rete_module::manifest::LifecycleHook::OnEntitlementExpire
        );
        assert_eq!(
            sink.take(),
            vec![HookInvocation {
                module: rete_module::manifest::ModuleId::new("ui.branding"),
                hook: rete_module::manifest::LifecycleHook::OnEntitlementExpire,
            }]
        );
        assert!(dispatch.effect.default_theme);
        assert!(!dispatch.effect.cuts_session);
        assert!(!dispatch.effect.cuts_connection);
        assert!(!dispatch.effect.cuts_other_modules);

        // Staying expired does not repeat the hook.
        assert!(observe_verdict(&expired, &tracker, &dispatcher).is_none());
        assert!(sink.take().is_empty());

        // Valid verdict resets the state; a later expiry dispatches again.
        let valid = evaluate_entitlement(&config, 1_000);
        assert!(observe_verdict(&valid, &tracker, &dispatcher).is_none());
        assert!(sink.take().is_empty());
        assert!(observe_verdict(&expired, &tracker, &dispatcher).is_some());
        assert_eq!(sink.take().len(), 1);
    }

    #[test]
    fn absent_verdict_emits_no_expiry_hook() {
        let sink = Arc::new(RecordingSink(Mutex::new(Vec::new())));
        let dispatcher = EntitlementDispatcher::new(
            rete_module::manifest::seeds::seed_manifests(),
            sink.clone(),
        );
        let tracker = EntitlementExpiryTracker::default();
        let absent = EntitlementVerdict::Absent(AbsentReason::NoToken);
        assert!(observe_verdict(&absent, &tracker, &dispatcher).is_none());
        assert!(sink.take().is_empty());
    }

    struct PanickingSink;

    impl EntitlementHookSink for PanickingSink {
        fn invoked(&self, _invocation: &HookInvocation) {
            panic!("sink failure");
        }
    }

    #[test]
    fn panicking_entitlement_hook_sink_does_not_escape_dispatch() {
        let manifests = rete_module::manifest::seeds::seed_manifests();
        let dispatcher = EntitlementDispatcher::new(manifests, Arc::new(PanickingSink));
        let expired = EntitlementVerdict::Expired(
            signer()
                .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_000)
                .unwrap(),
        );
        let dispatch = dispatcher.dispatch_expire(&expired);
        assert_eq!(dispatch.invocations.len(), 1);
        assert_eq!(dispatch.invocations[0].module.as_str(), "ui.branding");
    }

    #[test]
    fn shipping_config_file_supplies_issuers_ids_token_path_and_brand_theme() {
        let temp = TempDir::new("shipping-config");
        let signer = signer();
        let issuer = signer.trusted_issuer();
        let token_path = temp.path("entitlement-token.cbor");
        let valid = signer
            .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_100)
            .unwrap();
        fs::write(&token_path, valid.to_cbor()).unwrap();
        let config_path = temp.path("entitlement.json");
        let body = serde_json::json!({
            "schema_version": 1,
            "trusted_issuers": [{
                "key_id": hex32(*issuer.key_id.as_bytes()),
                "public_key": hex::encode(issuer.public_key.as_bytes()),
            }],
            "organization_id": hex32([0xaa; 16]),
            "brand_theme": {
                "light": {
                    "accent": "#005b9b",
                    "background": "#ffffff",
                    "foreground": "#0a2038",
                    "surface": "#f5faff",
                    "on_accent": "#ffffff",
                    "danger": "#bd2434"
                },
                "dark": {
                    "accent": "#90d9ff",
                    "background": "#050f1d",
                    "foreground": "#f7fbff",
                    "surface": "#132639",
                    "on_accent": "#05172a",
                    "danger": "#ffb1b7"
                }
            }
        })
        .to_string();
        fs::write(&config_path, body).unwrap();

        let config = EntitlementConfig::from_lookup_with_default(|_| None, Some(&config_path)).unwrap();
        assert_eq!(config.token_file, Some(token_path.clone()));
        assert_eq!(config.org_id, Some(org_id()));
        assert_eq!(config.trusted_issuers, vec![issuer.clone()]);
        assert!(config.brand_theme.is_some());

        let verdict = evaluate_entitlement(&config, 1_000);
        assert_eq!(
            EntitlementStatus::from_verdict(&verdict).state,
            "valid"
        );
        let snapshot_theme = BrandThemeStatus::from_bundle(config.brand_theme.as_ref().unwrap());
        let value = serde_json::to_value(&snapshot_theme).unwrap();
        assert_eq!(value["light"]["accent"], "#005b9b");
        assert_eq!(value["light"]["onAccent"], "#ffffff");
        assert_eq!(value["dark"]["background"], "#050f1d");

        // Expired token still returns the theme payload; the client policy
        // decides to fall back to the default palette.
        let expired = evaluate_entitlement(&config, 1_101);
        assert_eq!(EntitlementStatus::from_verdict(&expired).state, "expired");
        assert!(config.brand_theme.is_some());

        // Environment values override the file fields.
        let updated_path = temp.path("other-token.cbor");
        let overridden = EntitlementConfig::from_lookup_with_default(
            lookup(&[
                (ENV_CONFIG_FILE, config_path.display().to_string()),
                (ENV_TOKEN_FILE, updated_path.display().to_string()),
                (ENV_DEVICE_ID, hex32([0xbb; 16])),
                (ENV_ISSUERS, issuer_env(&signer.trusted_issuer())),
            ]),
            None,
        )
        .unwrap();
        assert_eq!(overridden.token_file, Some(updated_path));
        assert_eq!(overridden.device_id, Some(device_id()));
        assert_eq!(overridden.org_id, Some(org_id()));
        assert!(overridden.brand_theme.is_some());

        // An explicit missing config path fails closed instead of silently
        // dropping trusted issuers.
        let missing = EntitlementConfig::from_lookup_with_default(
            lookup(&[(
                ENV_CONFIG_FILE,
                temp.path("missing.json").display().to_string(),
            )]),
            None,
        )
        .unwrap_err();
        assert!(missing.to_string().contains("missing.json"));
    }

    #[test]
    fn white_label_build_license_status_is_valid_and_never_cuts() {
        let status = EntitlementStatus::valid_build_license();
        assert_eq!(status.state, "valid");
        assert_eq!(status.theme, "branding");
        assert_eq!(status.fallback_reason, None);
        assert_eq!(status.absent_reason, None);
        assert!(!status.default_theme);
        assert!(!status.cuts_session && !status.cuts_connection && !status.cuts_other_modules);
    }

    #[test]
    fn absent_default_matches_base_behavior() {
        let status = EntitlementStatus::absent_default();
        assert_eq!(status.state, "absent");
        assert_eq!(status.theme, "default");
        assert_eq!(status.fallback_reason, Some("entitlement_required"));
        assert_eq!(status.absent_reason, Some("no_token"));
        assert!(status.default_theme);
        assert!(!status.cuts_session && !status.cuts_connection && !status.cuts_other_modules);
    }
}
