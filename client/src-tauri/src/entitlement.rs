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
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use rete_entitlement::hex;
use rete_entitlement::token_file::verify_token_file;
use rete_module::decision::EntitlementState;
use rete_module::entitlement::{
    AbsentReason, EntitlementVerdict, EntitlementVerifyContext, ThemeFallback, ThemeSelection,
    TrustedIssuer, resolve_theme_fallback,
};
use rete_module::identity::{DeviceId, KeyId, OrgId, PublicKey};
use rete_module::reason::ReasonCode;
use serde::Serialize;
use tracing::warn;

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
}

impl EntitlementConfig {
    /// Builds a configuration from an explicit key lookup.
    ///
    /// Empty and whitespace-only values are treated as absent. Malformed
    /// identifiers or issuer entries are reported as configuration errors.
    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let value = |key: &str| {
            lookup(key)
                .map(|raw| raw.trim().to_owned())
                .filter(|trimmed| !trimmed.is_empty())
        };

        let token_file = value(ENV_TOKEN_FILE).map(PathBuf::from);
        let org_id = match value(ENV_ORG_ID) {
            Some(raw) => Some(OrgId::from_bytes(
                hex::decode_fixed::<16>(&raw).ok_or_else(|| {
                    ConfigError::new(format!("{ENV_ORG_ID} must be 32 hex characters"))
                })?,
            )),
            None => None,
        };
        let device_id = match value(ENV_DEVICE_ID) {
            Some(raw) => Some(DeviceId::from_bytes(
                hex::decode_fixed::<16>(&raw).ok_or_else(|| {
                    ConfigError::new(format!("{ENV_DEVICE_ID} must be 32 hex characters"))
                })?,
            )),
            None => None,
        };
        let trusted_issuers = match value(ENV_ISSUERS) {
            Some(raw) => parse_trusted_issuers(&raw)?,
            None => Vec::new(),
        };
        Ok(Self {
            token_file,
            org_id,
            device_id,
            trusted_issuers,
        })
    }

    /// Reads the documented configuration inputs from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| {
            let suffix = key.strip_prefix("RETE_").unwrap_or(key);
            crate::env_compat::var(suffix).ok()
        })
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

/// Status for the current process environment and current Unix time.
pub fn current_status() -> EntitlementStatus {
    let config = match EntitlementConfig::from_env() {
        Ok(config) => config,
        Err(error) => {
            warn!(%error, "invalid product entitlement configuration; using the default theme");
            EntitlementConfig::default()
        }
    };
    EntitlementStatus::from_verdict(&evaluate_entitlement(&config, unix_now()))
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
    fn env_inputs_dual_read_prefers_rete_and_accepts_legacy_airhand() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap();
        let legacy = |key: &str| key.replacen("RETE_", "AIRHAND_", 1);
        let keys = [
            ENV_TOKEN_FILE,
            ENV_ORG_ID,
            ENV_DEVICE_ID,
            ENV_ISSUERS,
        ];
        let clear = || {
            for key in keys {
                // SAFETY: guarded by ENV_LOCK and each test only touches these keys.
                unsafe {
                    std::env::remove_var(key);
                    std::env::remove_var(legacy(key));
                }
            }
        };
        clear();

        // unset
        assert_eq!(EntitlementConfig::from_env().unwrap().token_file, None);

        // old-only
        // SAFETY: guarded by ENV_LOCK.
        unsafe { std::env::set_var(legacy(ENV_TOKEN_FILE), "/tmp/old-token.cbor") };
        assert_eq!(
            EntitlementConfig::from_env().unwrap().token_file,
            Some(PathBuf::from("/tmp/old-token.cbor"))
        );

        // new-only
        // SAFETY: guarded by ENV_LOCK.
        unsafe {
            std::env::remove_var(legacy(ENV_TOKEN_FILE));
            std::env::set_var(ENV_TOKEN_FILE, "/tmp/new-token.cbor");
        }
        assert_eq!(
            EntitlementConfig::from_env().unwrap().token_file,
            Some(PathBuf::from("/tmp/new-token.cbor"))
        );

        // both: new wins
        // SAFETY: guarded by ENV_LOCK.
        unsafe { std::env::set_var(legacy(ENV_TOKEN_FILE), "/tmp/old-token.cbor") };
        assert_eq!(
            EntitlementConfig::from_env().unwrap().token_file,
            Some(PathBuf::from("/tmp/new-token.cbor"))
        );

        clear();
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
