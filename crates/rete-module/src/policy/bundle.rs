//! Frozen M1 policy bundle format, canonical CBOR codec and integrity rules.
//!
//! The 14-element array layout and signing input are frozen by PRD-3 형식
//! 동결표 and E-05:
//!
//! ```text
//! [org_id, audience, version, issued, expires, module_actions,
//!  fixed_settings, policy_tags, read_only_kinds, time_limited_secs,
//!  issuer, peer_allowlists, apply_phase, signature]
//! ```
//!
//! `PolicyBundle::from_cbor` performs the strict canonical CBOR decode and the
//! validator integrity checks (unknown module/tag/setting, limit checks,
//! `read_only`/`time_limited` consistency). Signature, pin, audience, version,
//! time and revocation checks live in [`super::verify`].

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::identity::{KeyId, OrgId, Signature};
use crate::manifest::catalog;
use crate::manifest::{ReadOnlyKind, SettingKind};

use super::cbor::{
    CborError, Decoder, Encoder, decode_text_map, encode_map, encode_text, encode_uint,
};

/// Signature domain for organization-signed policy bundles.
pub const POLICY_SIGNATURE_DOMAIN: &str = "rete-policy-v1";

/// Legacy pre-rename policy-bundle signature domain, still accepted during
/// the one-major compatibility window.
pub const LEGACY_POLICY_SIGNATURE_DOMAIN: &str = "airhand-policy-v1";

/// Clock tolerance for future bundle issuance (`now < issued - 300` rejects).
pub const FUTURE_ISSUED_TOLERANCE_SECS: u64 = 300;

/// Retention window after bundle expiry (72 hours = 259,200 seconds).
pub const POLICY_TTL_RETENTION_SECS: u64 = 72 * 60 * 60;

/// Maximum stale age of a revocation list (72 hours = 259,200 seconds).
pub const REVOCATION_MAX_STALE_SECS: u64 = 72 * 60 * 60;

/// Maximum distinct module entries in one bundle map.
pub const MAX_BUNDLE_MODULES: usize = 128;

/// Maximum policy tags in one bundle.
pub const MAX_BUNDLE_TAGS: usize = 64;

/// Maximum fixed-setting entries in one bundle.
pub const MAX_FIXED_SETTINGS: usize = 128;

/// Maximum byte length of any string inside a bundle.
pub const MAX_BUNDLE_STRING_BYTES: usize = 256;

/// Frozen tag-to-module expansion table (PRD-3 section 9).
pub const POLICY_TAG_MODULES: [(&str, &[&str]); 5] = [
    ("shell", &["terminal", "automation.cli", "automation.mcp"]),
    ("file-transfer", &["files.manager", "clipboard.files"]),
    ("network", &["net.port-forward", "session.direct"]),
    (
        "capture",
        &["media.camera", "media.mic", "session.recording"],
    ),
    ("input", &["input.gamepad", "usb.dock"]),
];

/// Returns the modules a policy tag expands to, or `None` for an unknown tag.
pub fn tag_modules(tag: &str) -> Option<&'static [&'static str]> {
    POLICY_TAG_MODULES
        .iter()
        .find(|(name, _)| *name == tag)
        .map(|(_, modules)| *modules)
}

/// Returns all known policy tags.
pub fn known_policy_tags() -> &'static [&'static str] {
    &["shell", "file-transfer", "network", "capture", "input"]
}

/// Fixed-setting owners: modules whose `settings_schema` declares `key`.
pub(crate) fn fixed_setting_owners(key: &str) -> Vec<(&'static str, String)> {
    let mut owners = Vec::new();
    for spec in catalog::module_specs() {
        if let Some(schema) = catalog::settings_schema(spec.id) {
            for setting in schema.keys {
                if setting.key == key {
                    owners.push((spec.id, setting.key));
                }
            }
        }
    }
    owners
}

fn known_module(module: &str) -> Result<(), BundleError> {
    catalog::module_spec(module)
        .map(|_| ())
        .ok_or_else(|| BundleError::UnknownModule(module.to_owned()))
}

/// Bundle policy action (`0=allow, 1=deny, 2=approval_required, 3=read_only,
/// 4=time_limited`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BundleAction {
    /// `0`: allow.
    Allow = 0,
    /// `1`: deny.
    Deny = 1,
    /// `2`: approval required.
    ApprovalRequired = 2,
    /// `3`: read-only constraint.
    ReadOnly = 3,
    /// `4`: time-limited constraint.
    TimeLimited = 4,
}

impl BundleAction {
    /// Decodes a wire action byte.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Allow),
            1 => Some(Self::Deny),
            2 => Some(Self::ApprovalRequired),
            3 => Some(Self::ReadOnly),
            4 => Some(Self::TimeLimited),
            _ => None,
        }
    }

    /// Returns the wire action byte.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Bundle apply timing (`0=immediate, 1=next module session`).
///
/// The deny effect is immediate in both rows of the PRD-3 apply table;
/// constraints and allow wait for the next module session in both rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ApplyPhase {
    /// `0`: immediate.
    Immediate = 0,
    /// `1`: next session.
    NextSession = 1,
}

impl ApplyPhase {
    /// Decodes a wire apply-phase byte.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Immediate),
            1 => Some(Self::NextSession),
            _ => None,
        }
    }

    /// Returns the wire apply-phase byte.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Fixed setting entry `[value, lock reason]`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FixedSetting {
    /// String-encoded value parsed against the module `settings_schema`.
    pub value: String,
    /// UI lock reason.
    pub lock_reason: String,
}

/// Policy bundle integrity validation error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BundleError {
    /// Canonical CBOR, arity, type, field-size, trailing-byte or map-order
    /// violation.
    InvalidEncoding,
    /// Unknown or out-of-range action byte.
    InvalidAction(u8),
    /// Apply-phase byte is not `0` or `1`.
    InvalidApplyPhase(u8),
    /// Read-only kind byte is outside `0..=3`.
    InvalidReadOnlyKind(u8),
    /// Time limit is zero or outside the `u32` range.
    InvalidTimeLimit(u64),
    /// Module identifier is not in the 61-module registry.
    UnknownModule(String),
    /// Policy tag is not in the frozen tag table.
    UnknownTag(String),
    /// Fixed-setting key is not declared by any module `settings_schema`.
    UnknownFixedSettingKey(String),
    /// Fixed-setting value fails `SettingKind` parsing.
    InvalidFixedSettingValue(String),
    /// Read-only kind differs from the module manifest declaration.
    ReadOnlyKindMismatch {
        /// Module key.
        module: String,
        /// Manifest declaration (`None` when unsupported).
        expected: Option<ReadOnlyKind>,
        /// Wire value from the bundle.
        actual: u8,
    },
    /// A declared action requires a constraint entry that is missing.
    MissingConstraint {
        /// Constraint kind name.
        kind: &'static str,
        /// Module key.
        module: String,
    },
    /// Constraint map carries an entry for a module without that action.
    ExtraConstraint {
        /// Constraint kind name.
        kind: &'static str,
        /// Module key.
        module: String,
    },
    /// Module/tag/setting count exceeds the frozen limit.
    LimitExceeded {
        /// Limit name.
        limit: &'static str,
    },
    /// String exceeds 256 bytes.
    StringTooLong {
        /// Field description.
        field: &'static str,
    },
    /// `issued > expires`.
    InvalidValidityWindow,
}

impl fmt::Display for BundleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BundleError::InvalidEncoding => write!(f, "invalid canonical CBOR or bundle shape"),
            BundleError::InvalidAction(value) => write!(f, "invalid policy action {value}"),
            BundleError::InvalidApplyPhase(value) => write!(f, "invalid apply phase {value}"),
            BundleError::InvalidReadOnlyKind(value) => {
                write!(f, "invalid read_only kind {value}")
            }
            BundleError::InvalidTimeLimit(value) => write!(f, "invalid time limit {value}"),
            BundleError::UnknownModule(module) => write!(f, "unknown module {module}"),
            BundleError::UnknownTag(tag) => write!(f, "unknown policy tag {tag}"),
            BundleError::UnknownFixedSettingKey(key) => write!(f, "unknown fixed setting {key}"),
            BundleError::InvalidFixedSettingValue(key) => {
                write!(f, "invalid fixed setting value for {key}")
            }
            BundleError::ReadOnlyKindMismatch {
                module,
                expected,
                actual,
            } => write!(
                f,
                "read_only kind {actual} for {module} differs from manifest {expected:?}"
            ),
            BundleError::MissingConstraint { kind, module } => {
                write!(f, "missing {kind} constraint for {module}")
            }
            BundleError::ExtraConstraint { kind, module } => {
                write!(f, "extra {kind} constraint for {module}")
            }
            BundleError::LimitExceeded { limit } => write!(f, "bundle {limit} limit exceeded"),
            BundleError::StringTooLong { field } => write!(f, "{field} exceeds 256 bytes"),
            BundleError::InvalidValidityWindow => write!(f, "issued is later than expires"),
        }
    }
}

impl std::error::Error for BundleError {}

impl From<CborError> for BundleError {
    fn from(_: CborError) -> Self {
        BundleError::InvalidEncoding
    }
}

/// Decoded and integrity-validated M1 policy bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyBundle {
    org_id: OrgId,
    audience: [u8; 16],
    version: u64,
    issued: u64,
    expires: u64,
    module_actions: BTreeMap<String, BundleAction>,
    fixed_settings: BTreeMap<String, FixedSetting>,
    policy_tags: BTreeMap<String, BundleAction>,
    read_only_kinds: BTreeMap<String, u8>,
    time_limited_secs: BTreeMap<String, u32>,
    issuer: KeyId,
    peer_allowlists: BTreeMap<String, Vec<[u8; 16]>>,
    apply_phase: ApplyPhase,
    signature: Signature,
}

impl PolicyBundle {
    /// Builds an unsigned bundle with the required scalar fields and empty
    /// maps. The signature placeholder is all zero bytes.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        org_id: OrgId,
        audience: [u8; 16],
        version: u64,
        issued: u64,
        expires: u64,
        issuer: KeyId,
        apply_phase: ApplyPhase,
    ) -> Self {
        Self {
            org_id,
            audience,
            version,
            issued,
            expires,
            module_actions: BTreeMap::new(),
            fixed_settings: BTreeMap::new(),
            policy_tags: BTreeMap::new(),
            read_only_kinds: BTreeMap::new(),
            time_limited_secs: BTreeMap::new(),
            issuer,
            peer_allowlists: BTreeMap::new(),
            apply_phase,
            signature: Signature::from_bytes([0; 64]),
        }
    }

    /// Organization identifier.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Audience identifier (device ID or group ID).
    pub const fn audience(&self) -> &[u8; 16] {
        &self.audience
    }

    /// Monotonic version (compared inside one audience only).
    pub const fn version(&self) -> u64 {
        self.version
    }

    /// Issuance time (Unix seconds).
    pub const fn issued(&self) -> u64 {
        self.issued
    }

    /// Expiry time (Unix seconds).
    pub const fn expires(&self) -> u64 {
        self.expires
    }

    /// Module-level actions.
    pub fn module_actions(&self) -> &BTreeMap<String, BundleAction> {
        &self.module_actions
    }

    /// Fixed settings map.
    pub fn fixed_settings(&self) -> &BTreeMap<String, FixedSetting> {
        &self.fixed_settings
    }

    /// Policy tag actions.
    pub fn policy_tags(&self) -> &BTreeMap<String, BundleAction> {
        &self.policy_tags
    }

    /// Read-only kind map (`module -> 0..=3`).
    pub fn read_only_kinds(&self) -> &BTreeMap<String, u8> {
        &self.read_only_kinds
    }

    /// Time-limited seconds map.
    pub fn time_limited_secs(&self) -> &BTreeMap<String, u32> {
        &self.time_limited_secs
    }

    /// Issuer key ID (first 16 bytes of SHA-256(org public key)).
    pub const fn issuer(&self) -> &KeyId {
        &self.issuer
    }

    /// Relative peer allowlists per module.
    pub fn peer_allowlists(&self) -> &BTreeMap<String, Vec<[u8; 16]>> {
        &self.peer_allowlists
    }

    /// Apply timing.
    pub const fn apply_phase(&self) -> ApplyPhase {
        self.apply_phase
    }

    /// Ed25519 signature over [`PolicyBundle::signing_input`].
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    /// Sets the signature.
    pub fn set_signature(&mut self, signature: Signature) {
        self.signature = signature;
    }

    /// Builder-style signature setter.
    pub fn with_signature(mut self, signature: Signature) -> Self {
        self.signature = signature;
        self
    }

    /// Adds or replaces a module action.
    pub fn set_module_action(&mut self, module: impl Into<String>, action: BundleAction) {
        self.module_actions.insert(module.into(), action);
    }

    /// Adds or replaces a policy tag action.
    pub fn set_policy_tag(&mut self, tag: impl Into<String>, action: BundleAction) {
        self.policy_tags.insert(tag.into(), action);
    }

    /// Adds or replaces a fixed setting.
    pub fn set_fixed_setting(
        &mut self,
        key: impl Into<String>,
        value: impl Into<String>,
        lock_reason: impl Into<String>,
    ) {
        self.fixed_settings.insert(
            key.into(),
            FixedSetting {
                value: value.into(),
                lock_reason: lock_reason.into(),
            },
        );
    }

    /// Adds or replaces a read-only kind entry.
    pub fn set_read_only_kind(&mut self, module: impl Into<String>, kind: ReadOnlyKind) {
        self.read_only_kinds.insert(module.into(), kind.as_u8());
    }

    /// Adds or replaces a time limit in seconds.
    pub fn set_time_limited_secs(&mut self, module: impl Into<String>, secs: u32) {
        self.time_limited_secs.insert(module.into(), secs);
    }

    /// Adds or replaces a peer allowlist.
    pub fn set_peer_allowlist(&mut self, module: impl Into<String>, peers: Vec<[u8; 16]>) {
        self.peer_allowlists.insert(module.into(), peers);
    }

    fn encode_elements(&self, encoder: &mut Encoder) {
        encoder.bytes(self.org_id.as_bytes());
        encoder.bytes(&self.audience);
        encoder.uint(self.version);
        encoder.uint(self.issued);
        encoder.uint(self.expires);
        encoder.raw(&encode_actions(&self.module_actions));
        encoder.raw(&encode_fixed_settings(&self.fixed_settings));
        encoder.raw(&encode_actions(&self.policy_tags));
        encoder.raw(&encode_u8_map(&self.read_only_kinds));
        encoder.raw(&encode_u32_map(&self.time_limited_secs));
        encoder.bytes(self.issuer.as_bytes());
        encoder.raw(&encode_peer_allowlists(&self.peer_allowlists));
        encoder.uint(u64::from(self.apply_phase.as_u8()));
    }

    fn encode_body(&self, encoder: &mut Encoder) {
        encoder.array(13);
        self.encode_elements(encoder);
    }

    /// Returns the exact bytes the organization key signs:
    /// `rete-policy-v1 || 0x00 || u32 BE length || canonical CBOR of the
    /// first 13 elements (array header 13)`.
    pub fn signing_input(&self) -> Vec<u8> {
        self.signing_input_with_domain(POLICY_SIGNATURE_DOMAIN)
    }

    /// Returns the exact signing input using an explicit domain string.
    ///
    /// New signatures use [`POLICY_SIGNATURE_DOMAIN`]; this helper lets
    /// callers and compatibility tests construct the legacy
    /// `airhand-policy-v1` input accepted for one major.
    pub fn signing_input_with_domain(&self, domain: &str) -> Vec<u8> {
        let mut encoder = Encoder::new();
        self.encode_body(&mut encoder);
        let body = encoder.into_bytes();
        let length = u32::try_from(body.len()).expect("policy bundle body fits in u32");
        let mut out = Vec::with_capacity(domain.len() + 1 + 4 + body.len());
        out.extend_from_slice(domain.as_bytes());
        out.push(0x00);
        out.extend_from_slice(&length.to_be_bytes());
        out.extend_from_slice(&body);
        out
    }

    /// Encodes the full 14-element bundle as canonical CBOR.
    pub fn to_cbor(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(14);
        self.encode_elements(&mut encoder);
        encoder.bytes(self.signature.as_bytes());
        encoder.into_bytes()
    }

    /// Decodes a bundle from canonical CBOR and applies the E-05 integrity
    /// rules. Signature and runtime checks are performed by
    /// [`super::verify_policy_bundle`].
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, BundleError> {
        let mut decoder = Decoder::new(bytes);
        decoder.expect_array_len(14)?;
        let org_id = OrgId::from_bytes(decoder.bytes_exact::<16>()?);
        let audience = decoder.bytes_exact::<16>()?;
        let version = decoder.uint()?;
        let issued = decoder.uint()?;
        let expires = decoder.uint()?;
        let module_actions = decode_action_map(&mut decoder)?;
        let fixed_settings = decode_fixed_settings_map(&mut decoder)?;
        let policy_tags = decode_action_map(&mut decoder)?;
        let read_only_kinds: BTreeMap<String, u8> =
            decode_text_map(&mut decoder, |decoder, _| decoder.u8())?
                .into_iter()
                .collect();
        let time_limited_raw: BTreeMap<String, u64> =
            decode_text_map(&mut decoder, |decoder, _| decoder.uint())?
                .into_iter()
                .collect();
        let mut time_limited_secs = BTreeMap::new();
        for (module, secs) in time_limited_raw {
            if secs == 0 || secs > u64::from(u32::MAX) {
                return Err(BundleError::InvalidTimeLimit(secs));
            }
            time_limited_secs.insert(module, secs as u32);
        }
        let issuer = KeyId::from_bytes(decoder.bytes_exact::<16>()?);
        let peer_allowlists = decode_peer_allowlists_map(&mut decoder)?;
        let apply_raw = decoder.u8()?;
        let apply_phase =
            ApplyPhase::from_u8(apply_raw).ok_or(BundleError::InvalidApplyPhase(apply_raw))?;
        let signature = Signature::from_bytes(decoder.bytes_exact::<64>()?);
        decoder.finish()?;
        let bundle = Self {
            org_id,
            audience,
            version,
            issued,
            expires,
            module_actions,
            fixed_settings,
            policy_tags,
            read_only_kinds,
            time_limited_secs,
            issuer,
            peer_allowlists,
            apply_phase,
            signature,
        };
        bundle.validate()?;
        Ok(bundle)
    }

    /// Applies the E-05 validator integrity rules.
    pub fn validate(&self) -> Result<(), BundleError> {
        check_string_len("module_actions", &self.module_actions)?;
        check_string_len("policy_tags", &self.policy_tags)?;
        check_string_len("read_only_kinds", &self.read_only_kinds)?;
        check_string_len("time_limited_secs", &self.time_limited_secs)?;
        check_string_len("peer_allowlists", &self.peer_allowlists)?;
        for (key, setting) in &self.fixed_settings {
            check_one_string("fixed setting key", key)?;
            check_one_string("fixed setting value", &setting.value)?;
            check_one_string("fixed setting lock reason", &setting.lock_reason)?;
        }
        if self.module_actions.len() > MAX_BUNDLE_MODULES
            || self.read_only_kinds.len() > MAX_BUNDLE_MODULES
            || self.time_limited_secs.len() > MAX_BUNDLE_MODULES
            || self.peer_allowlists.len() > MAX_BUNDLE_MODULES
        {
            return Err(BundleError::LimitExceeded { limit: "modules" });
        }
        if self.policy_tags.len() > MAX_BUNDLE_TAGS {
            return Err(BundleError::LimitExceeded { limit: "tags" });
        }
        if self.fixed_settings.len() > MAX_FIXED_SETTINGS {
            return Err(BundleError::LimitExceeded {
                limit: "fixed settings",
            });
        }
        if self.issued > self.expires {
            return Err(BundleError::InvalidValidityWindow);
        }

        let mut declared_read_only = BTreeSet::new();
        let mut declared_time_limited = BTreeSet::new();

        for (module, action) in &self.module_actions {
            known_module(module)?;
            match action {
                BundleAction::ReadOnly => {
                    declared_read_only.insert(module.clone());
                }
                BundleAction::TimeLimited => {
                    declared_time_limited.insert(module.clone());
                }
                _ => {}
            }
        }
        for (tag, action) in &self.policy_tags {
            let modules = tag_modules(tag).ok_or_else(|| BundleError::UnknownTag(tag.clone()))?;
            match action {
                BundleAction::ReadOnly => {
                    for module in modules {
                        declared_read_only.insert((*module).to_owned());
                    }
                }
                BundleAction::TimeLimited => {
                    for module in modules {
                        declared_time_limited.insert((*module).to_owned());
                    }
                }
                _ => {}
            }
        }

        for (module, raw) in &self.read_only_kinds {
            known_module(module)?;
            if !declared_read_only.contains(module) {
                return Err(BundleError::ExtraConstraint {
                    kind: "read_only",
                    module: module.clone(),
                });
            }
            let actual =
                ReadOnlyKind::from_u8(*raw).ok_or(BundleError::InvalidReadOnlyKind(*raw))?;
            let expected = catalog::read_only_semantics(module);
            if expected != Some(actual) {
                return Err(BundleError::ReadOnlyKindMismatch {
                    module: module.clone(),
                    expected,
                    actual: *raw,
                });
            }
        }
        for module in &declared_read_only {
            if !self.read_only_kinds.contains_key(module) {
                return Err(BundleError::MissingConstraint {
                    kind: "read_only",
                    module: module.clone(),
                });
            }
        }

        for (module, secs) in &self.time_limited_secs {
            known_module(module)?;
            if !declared_time_limited.contains(module) {
                return Err(BundleError::ExtraConstraint {
                    kind: "time_limited",
                    module: module.clone(),
                });
            }
            if *secs == 0 {
                return Err(BundleError::InvalidTimeLimit(0));
            }
        }
        for module in &declared_time_limited {
            if !self.time_limited_secs.contains_key(module) {
                return Err(BundleError::MissingConstraint {
                    kind: "time_limited",
                    module: module.clone(),
                });
            }
        }

        for module in self.peer_allowlists.keys() {
            known_module(module)?;
        }

        for (key, setting) in &self.fixed_settings {
            let owners = fixed_setting_owners(key);
            if owners.is_empty() {
                return Err(BundleError::UnknownFixedSettingKey(key.clone()));
            }
            for (owner, key_name) in owners {
                let schema = catalog::settings_schema(owner)
                    .ok_or_else(|| BundleError::UnknownFixedSettingKey(key.clone()))?;
                let schema_key = schema
                    .keys
                    .iter()
                    .find(|item| item.key == key_name)
                    .ok_or_else(|| BundleError::UnknownFixedSettingKey(key.clone()))?;
                if !setting_value_valid(&schema_key.kind, &setting.value) {
                    return Err(BundleError::InvalidFixedSettingValue(key.clone()));
                }
            }
        }
        Ok(())
    }
}

fn check_one_string(field: &'static str, value: &str) -> Result<(), BundleError> {
    if value.len() > MAX_BUNDLE_STRING_BYTES {
        Err(BundleError::StringTooLong { field })
    } else {
        Ok(())
    }
}

fn check_string_len<V>(field: &'static str, map: &BTreeMap<String, V>) -> Result<(), BundleError> {
    for key in map.keys() {
        check_one_string(field, key)?;
    }
    Ok(())
}

fn decode_action_map(
    decoder: &mut Decoder<'_>,
) -> Result<BTreeMap<String, BundleAction>, BundleError> {
    let entries = decode_text_map(decoder, |decoder, _| decoder.u8())?;
    let mut map = BTreeMap::new();
    for (key, raw) in entries {
        let action = BundleAction::from_u8(raw).ok_or(BundleError::InvalidAction(raw))?;
        map.insert(key, action);
    }
    Ok(map)
}

fn decode_fixed_settings_map(
    decoder: &mut Decoder<'_>,
) -> Result<BTreeMap<String, FixedSetting>, BundleError> {
    let entries = decode_text_map(decoder, |decoder, _| {
        decoder.expect_array_len(2)?;
        let value = decoder.text()?.to_owned();
        let lock_reason = decoder.text()?.to_owned();
        Ok(FixedSetting { value, lock_reason })
    })?;
    Ok(entries.into_iter().collect())
}

fn decode_peer_allowlists_map(
    decoder: &mut Decoder<'_>,
) -> Result<BTreeMap<String, Vec<[u8; 16]>>, BundleError> {
    let entries = decode_text_map(decoder, |decoder, _| {
        let len = decoder.array_len()?;
        let mut peers = Vec::with_capacity(len);
        for _ in 0..len {
            peers.push(decoder.bytes_exact::<16>()?);
        }
        Ok(peers)
    })?;
    Ok(entries.into_iter().collect())
}

fn encode_actions(map: &BTreeMap<String, BundleAction>) -> Vec<u8> {
    encode_map(
        map.iter()
            .map(|(key, action)| (encode_text(key), encode_uint(u64::from(action.as_u8()))))
            .collect(),
    )
}

fn encode_fixed_settings(map: &BTreeMap<String, FixedSetting>) -> Vec<u8> {
    encode_map(
        map.iter()
            .map(|(key, setting)| {
                let mut value = Encoder::new();
                value.array(2);
                value.text(&setting.value);
                value.text(&setting.lock_reason);
                (encode_text(key), value.into_bytes())
            })
            .collect(),
    )
}

fn encode_u8_map(map: &BTreeMap<String, u8>) -> Vec<u8> {
    encode_map(
        map.iter()
            .map(|(key, value)| (encode_text(key), encode_uint(u64::from(*value))))
            .collect(),
    )
}

fn encode_u32_map(map: &BTreeMap<String, u32>) -> Vec<u8> {
    encode_map(
        map.iter()
            .map(|(key, value)| (encode_text(key), encode_uint(u64::from(*value))))
            .collect(),
    )
}

fn encode_peer_allowlists(map: &BTreeMap<String, Vec<[u8; 16]>>) -> Vec<u8> {
    encode_map(
        map.iter()
            .map(|(key, peers)| {
                let mut value = Encoder::new();
                value.array(peers.len());
                for peer in peers {
                    value.bytes(peer);
                }
                (encode_text(key), value.into_bytes())
            })
            .collect(),
    )
}

/// Parses a fixed-setting value according to PRD-1 `SettingKind` (E-03).
pub(crate) fn setting_value_valid(kind: &SettingKind, value: &str) -> bool {
    match kind {
        SettingKind::Bool => value == "true" || value == "false",
        SettingKind::Int { min, max } => parse_shortest_i64(value)
            .map(|parsed| parsed >= *min && parsed <= *max)
            .unwrap_or(false),
        SettingKind::String { max_bytes } => value.len() <= *max_bytes as usize,
        SettingKind::Enum(values) => values.iter().any(|item| item == value),
    }
}

fn parse_shortest_i64(value: &str) -> Option<i64> {
    if value.is_empty() {
        return None;
    }
    let bytes = value.as_bytes();
    let (negative, digits) = if bytes[0] == b'-' {
        (true, &value[1..])
    } else if bytes[0] == b'+' {
        return None;
    } else {
        (false, value)
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if digits.len() > 1 && digits.starts_with('0') {
        return None;
    }
    if negative && digits == "0" {
        return None;
    }
    value.parse::<i64>().ok()
}
