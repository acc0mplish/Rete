//! E-06 fixture corpus loader and bundle corpus runner.
//!
//! The loader is pure: adapters read the key-injection file and corpus file
//! bytes from disk and pass them in. File formats follow the frozen E-06
//! section:
//!
//! * key injection: canonical CBOR array of exactly four 32-byte byte strings
//!   `[org public key, server verify key, device registration public key,
//!   test-only signing seed]`; HKDF-SHA256 derives the org, server and device
//!   Ed25519 seeds with 32 zero-byte salt and exact info strings, and the
//!   derived public keys must match the injected keys;
//! * bundle corpus: canonical CBOR array of entries `[state map, expected
//!   result u8, expected reason u8]` with only the frozen keys.
//!
//! HKDF and Ed25519 public-key derivation stay behind
//! [`FixtureKeyDerivation`] so the pure core keeps zero cryptography
//! dependencies; the real adapter implements them with real Ed25519/HKDF and
//! tests use a deterministic fixture port.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::decision::{AuditAvailability, Decision, EntitlementState};
use crate::identity::{
    AdminApprovalChannel, DeviceId, GroupId, IdentityCrypto, KeyId, OrgId, OrgPin, PublicKey,
    Signature, derive_key_id, pin_org_key_from_admin_channel,
};
use crate::reason::ReasonCode;

use super::bundle::PolicyBundle;
use super::cbor::{Decoder, check_raw_key_order, decode_bytes16_map};
use super::evaluate::{EvaluationPhase, LocalPolicyAction, PolicyEvaluationRequest};
use super::store::PolicyWorkspace;
use super::verify::{PolicyVerifyContext, RevocationInput};

/// HKDF-SHA256 info for the organization fixture signing seed.
pub const FIXTURE_INFO_ORG: &[u8] = b"rete-fixture-org";
/// HKDF-SHA256 info for the server fixture signing seed.
pub const FIXTURE_INFO_SERVER: &[u8] = b"rete-fixture-server";
/// HKDF-SHA256 info for the device fixture signing seed.
pub const FIXTURE_INFO_DEVICE: &[u8] = b"rete-fixture-device";

/// Legacy pre-rename HKDF-SHA256 info strings, retained for one-major
/// compatibility with existing fixture key-injection files.
pub const LEGACY_FIXTURE_INFO_ORG: &[u8] = b"airhand-fixture-org";
/// Legacy pre-rename server fixture signing-seed info.
pub const LEGACY_FIXTURE_INFO_SERVER: &[u8] = b"airhand-fixture-server";
/// Legacy pre-rename device fixture signing-seed info.
pub const LEGACY_FIXTURE_INFO_DEVICE: &[u8] = b"airhand-fixture-device";

/// Cryptography port required by the E-06 fixture loader.
///
/// Real adapters implement HKDF-SHA256 and Ed25519 public-key derivation;
/// tests may use a deterministic fixture. The core passes the exact E-06
/// inputs (IKM = test signing seed, salt = 32 zero bytes, info strings) and
/// compares the returned public key with the injected key.
pub trait FixtureKeyDerivation {
    /// HKDF-SHA256 (RFC 5869) with 32-byte output length.
    fn hkdf_sha256_32(&self, ikm: &[u8; 32], salt: &[u8; 32], info: &[u8]) -> [u8; 32];

    /// Ed25519 public key derived from a 32-byte signing seed.
    fn ed25519_public_key(&self, seed: &[u8; 32]) -> PublicKey;
}

/// Combined fixture crypto port used by the corpus runner.
pub trait PolicyFixtureCrypto: IdentityCrypto + FixtureKeyDerivation {}

impl<T> PolicyFixtureCrypto for T where T: IdentityCrypto + FixtureKeyDerivation {}

/// E-06 key-injection and corpus fixture error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FixtureError {
    /// Key injection file is not a canonical four-element 32-byte array.
    InvalidKeyFile,
    /// A derived fixture key does not match the injected public key.
    PublicKeyMismatch(&'static str),
    /// Two derived fixture seeds collided; info separation failed.
    DerivedSeedCollision,
    /// Corpus root or entry CBOR encoding is invalid.
    InvalidCorpusEncoding,
    /// One corpus entry is invalid.
    InvalidCorpusEntry {
        /// Zero-based entry index.
        index: usize,
        /// Human-readable reason.
        detail: String,
    },
    /// Module evaluation returned an unexpected engine error.
    EvaluationFailed {
        /// Zero-based entry index.
        index: usize,
    },
}

impl fmt::Display for FixtureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FixtureError::InvalidKeyFile => write!(f, "invalid fixture key file"),
            FixtureError::PublicKeyMismatch(kind) => {
                write!(f, "derived {kind} public key does not match injected key")
            }
            FixtureError::DerivedSeedCollision => {
                write!(f, "derived fixture signing seeds are not distinct")
            }
            FixtureError::InvalidCorpusEncoding => write!(f, "invalid fixture corpus CBOR"),
            FixtureError::InvalidCorpusEntry { index, detail } => {
                write!(f, "fixture corpus entry {index}: {detail}")
            }
            FixtureError::EvaluationFailed { index } => {
                write!(f, "fixture corpus entry {index}: evaluation failed")
            }
        }
    }
}

impl std::error::Error for FixtureError {}

/// Derived E-06 fixture key material.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyMaterial {
    org_public_key: PublicKey,
    server_public_key: PublicKey,
    device_public_key: PublicKey,
    org_seed: [u8; 32],
    server_seed: [u8; 32],
    device_seed: [u8; 32],
}

impl KeyMaterial {
    /// Injected organization public key.
    pub const fn org_public_key(&self) -> &PublicKey {
        &self.org_public_key
    }

    /// Injected server verification public key.
    pub const fn server_public_key(&self) -> &PublicKey {
        &self.server_public_key
    }

    /// Injected device registration public key.
    pub const fn device_public_key(&self) -> &PublicKey {
        &self.device_public_key
    }

    /// Derived organization signing seed.
    pub const fn org_seed(&self) -> &[u8; 32] {
        &self.org_seed
    }

    /// Derived server signing seed.
    pub const fn server_seed(&self) -> &[u8; 32] {
        &self.server_seed
    }

    /// Derived device signing seed.
    pub const fn device_seed(&self) -> &[u8; 32] {
        &self.device_seed
    }
}

/// Loads and validates an E-06 key-injection file.
pub fn load_key_material(
    crypto: &impl PolicyFixtureCrypto,
    bytes: &[u8],
) -> Result<KeyMaterial, FixtureError> {
    let mut decoder = Decoder::new(bytes);
    decoder
        .expect_array_len(4)
        .map_err(|_| FixtureError::InvalidKeyFile)?;
    let org_public_key = PublicKey::from_bytes(
        decoder
            .bytes_exact::<32>()
            .map_err(|_| FixtureError::InvalidKeyFile)?,
    );
    let server_public_key = PublicKey::from_bytes(
        decoder
            .bytes_exact::<32>()
            .map_err(|_| FixtureError::InvalidKeyFile)?,
    );
    let device_public_key = PublicKey::from_bytes(
        decoder
            .bytes_exact::<32>()
            .map_err(|_| FixtureError::InvalidKeyFile)?,
    );
    let signing_seed = decoder
        .bytes_exact::<32>()
        .map_err(|_| FixtureError::InvalidKeyFile)?;
    decoder.finish().map_err(|_| FixtureError::InvalidKeyFile)?;

    let salt = [0u8; 32];
    let primary = derive_key_material(
        crypto,
        &signing_seed,
        &salt,
        &org_public_key,
        &server_public_key,
        &device_public_key,
        (FIXTURE_INFO_ORG, FIXTURE_INFO_SERVER, FIXTURE_INFO_DEVICE),
    );
    match primary {
        Ok(material) => Ok(material),
        Err(primary_error @ FixtureError::PublicKeyMismatch(_)) => {
            let legacy = derive_key_material(
                crypto,
                &signing_seed,
                &salt,
                &org_public_key,
                &server_public_key,
                &device_public_key,
                (
                    LEGACY_FIXTURE_INFO_ORG,
                    LEGACY_FIXTURE_INFO_SERVER,
                    LEGACY_FIXTURE_INFO_DEVICE,
                ),
            );
            match legacy {
                Ok(material) => Ok(material),
                Err(_) => Err(primary_error),
            }
        }
        Err(error) => Err(error),
    }
}

#[allow(clippy::too_many_arguments)]
fn derive_key_material(
    crypto: &impl PolicyFixtureCrypto,
    signing_seed: &[u8; 32],
    salt: &[u8; 32],
    org_public_key: &PublicKey,
    server_public_key: &PublicKey,
    device_public_key: &PublicKey,
    info: (&[u8], &[u8], &[u8]),
) -> Result<KeyMaterial, FixtureError> {
    let (org_info, server_info, device_info) = info;
    let org_seed = crypto.hkdf_sha256_32(signing_seed, salt, org_info);
    let server_seed = crypto.hkdf_sha256_32(signing_seed, salt, server_info);
    let device_seed = crypto.hkdf_sha256_32(signing_seed, salt, device_info);

    if org_seed == server_seed || org_seed == device_seed || server_seed == device_seed {
        return Err(FixtureError::DerivedSeedCollision);
    }
    if crypto.ed25519_public_key(&org_seed) != *org_public_key {
        return Err(FixtureError::PublicKeyMismatch("org"));
    }
    if crypto.ed25519_public_key(&server_seed) != *server_public_key {
        return Err(FixtureError::PublicKeyMismatch("server"));
    }
    if crypto.ed25519_public_key(&device_seed) != *device_public_key {
        return Err(FixtureError::PublicKeyMismatch("device"));
    }

    Ok(KeyMaterial {
        org_public_key: *org_public_key,
        server_public_key: *server_public_key,
        device_public_key: *device_public_key,
        org_seed,
        server_seed,
        device_seed,
    })
}

/// One E-06 bundle corpus case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BundleCase {
    /// Evaluation instant (Unix seconds).
    pub now: u64,
    /// Organization identifier.
    pub org_id: OrgId,
    /// Local device identifier.
    pub device_id: DeviceId,
    /// Default audience and `last_versions` key.
    pub audience: [u8; 16],
    /// Organization-signed registration group membership.
    pub groups: Vec<GroupId>,
    /// Consumed version for [`BundleCase::audience`] when `last_versions` is
    /// absent or lacks that key.
    pub last_version: u64,
    /// Optional per-audience consumed version map.
    pub last_versions: Option<BTreeMap<[u8; 16], u64>>,
    /// Raw signed bundle payload bytes in receive order.
    pub payload: Vec<Vec<u8>>,
    /// Pre-verified stored last bundles (one per audience).
    pub stored: Vec<PolicyBundle>,
    /// Target module for module judgment; `None` means bundle acceptance.
    pub module: Option<String>,
    /// Module judgment phase.
    pub phase: EvaluationPhase,
    /// Host local policy action.
    pub local_policy: LocalPolicyAction,
    /// Controller peer ID; `None` means unregistered.
    pub peer_id: Option<DeviceId>,
    /// Audit log availability.
    pub audit_available: bool,
    /// Product entitlement input.
    pub entitlement: EntitlementState,
    /// Revocation input.
    pub revocation: RevocationInput,
    /// Expected result byte (`0=allow/accept, 1=deny/reject`).
    pub expected_result: u8,
    /// Expected reason byte (255 = none).
    pub expected_reason: u8,
}

/// Parses an E-06 bundle corpus file.
pub fn parse_bundle_corpus(bytes: &[u8]) -> Result<Vec<BundleCase>, FixtureError> {
    let mut decoder = Decoder::new(bytes);
    let len = decoder
        .array_len()
        .map_err(|_| FixtureError::InvalidCorpusEncoding)?;
    let mut cases = Vec::with_capacity(len);
    for index in 0..len {
        decoder
            .expect_array_len(3)
            .map_err(|_| case_error(index, "entry must be a 3-element array"))?;
        let case = parse_case(&mut decoder, index)?;
        cases.push(case);
    }
    decoder
        .finish()
        .map_err(|_| FixtureError::InvalidCorpusEncoding)?;
    Ok(cases)
}

fn case_error(index: usize, detail: impl Into<String>) -> FixtureError {
    FixtureError::InvalidCorpusEntry {
        index,
        detail: detail.into(),
    }
}

struct PartialCase {
    now: Option<u64>,
    org_id: Option<OrgId>,
    device_id: Option<DeviceId>,
    audience: Option<[u8; 16]>,
    groups: Option<Vec<GroupId>>,
    last_version: Option<u64>,
    last_versions: Option<BTreeMap<[u8; 16], u64>>,
    payload: Option<Vec<Vec<u8>>>,
    stored: Option<Vec<PolicyBundle>>,
    module: Option<Option<String>>,
    phase: Option<EvaluationPhase>,
    local_policy: Option<LocalPolicyAction>,
    peer_id: Option<DeviceId>,
    audit_available: Option<bool>,
    entitlement: Option<EntitlementState>,
    revocation: Option<RevocationInput>,
}

impl PartialCase {
    fn new() -> Self {
        Self {
            now: None,
            org_id: None,
            device_id: None,
            audience: None,
            groups: None,
            last_version: None,
            last_versions: None,
            payload: None,
            stored: None,
            module: None,
            phase: None,
            local_policy: None,
            peer_id: None,
            audit_available: None,
            entitlement: None,
            revocation: None,
        }
    }
}

fn parse_case(decoder: &mut Decoder<'_>, index: usize) -> Result<BundleCase, FixtureError> {
    let len = decoder
        .map_len()
        .map_err(|_| case_error(index, "input state must be a map"))?;
    let mut partial = PartialCase::new();
    let mut prev: Option<Vec<u8>> = None;
    for _ in 0..len {
        let start = decoder.position();
        let key = decoder
            .text()
            .map_err(|_| case_error(index, "state map keys must be text strings"))?
            .to_owned();
        let end = decoder.position();
        let raw = decoder
            .slice(start, end)
            .map_err(|_| case_error(index, "state map key out of bounds"))?
            .to_vec();
        check_raw_key_order(prev.as_deref(), &raw)
            .map_err(|_| case_error(index, "state map keys must be canonical and unique"))?;
        prev = Some(raw);

        match key.as_str() {
            "now" => {
                partial.now = Some(
                    decoder
                        .uint()
                        .map_err(|_| case_error(index, "now must be u64"))?,
                );
            }
            "org_id" => {
                partial.org_id = Some(OrgId::from_bytes(
                    decoder
                        .bytes_exact::<16>()
                        .map_err(|_| case_error(index, "org_id must be bstr 16"))?,
                ));
            }
            "device_id" => {
                partial.device_id =
                    Some(DeviceId::from_bytes(decoder.bytes_exact::<16>().map_err(
                        |_| case_error(index, "device_id must be bstr 16"),
                    )?));
            }
            "audience" => {
                partial.audience = Some(
                    decoder
                        .bytes_exact::<16>()
                        .map_err(|_| case_error(index, "audience must be bstr 16"))?,
                );
            }
            "groups" => {
                let count = decoder
                    .array_len()
                    .map_err(|_| case_error(index, "groups must be an array"))?;
                let mut groups = Vec::with_capacity(count);
                for _ in 0..count {
                    groups.push(GroupId::from_bytes(
                        decoder
                            .bytes_exact::<16>()
                            .map_err(|_| case_error(index, "groups entries must be bstr 16"))?,
                    ));
                }
                partial.groups = Some(groups);
            }
            "last_version" => {
                partial.last_version = Some(
                    decoder
                        .uint()
                        .map_err(|_| case_error(index, "last_version must be u64"))?,
                );
            }
            "last_versions" => {
                let entries = decode_bytes16_map(decoder, |decoder, _| decoder.uint())
                    .map_err(|_| case_error(index, "last_versions must be {bstr 16: u64}"))?;
                let map: BTreeMap<[u8; 16], u64> = entries.into_iter().collect();
                partial.last_versions = Some(map);
            }
            "payload" => {
                let count = decoder
                    .array_len()
                    .map_err(|_| case_error(index, "payload must be an array"))?;
                let mut payload = Vec::with_capacity(count);
                for _ in 0..count {
                    payload.push(
                        decoder
                            .bytes()
                            .map_err(|_| case_error(index, "payload items must be bstr"))?
                            .to_vec(),
                    );
                }
                partial.payload = Some(payload);
            }
            "stored" => {
                let count = decoder
                    .array_len()
                    .map_err(|_| case_error(index, "stored must be an array"))?;
                let mut stored = Vec::with_capacity(count);
                for _ in 0..count {
                    let bytes = decoder
                        .bytes()
                        .map_err(|_| case_error(index, "stored items must be bstr"))?;
                    let bundle = PolicyBundle::from_cbor(bytes)
                        .map_err(|_| case_error(index, "invalid stored bundle"))?;
                    stored.push(bundle);
                }
                partial.stored = Some(stored);
            }
            "module" => {
                let module = decoder
                    .text()
                    .map_err(|_| case_error(index, "module must be String"))?
                    .to_owned();
                partial.module = Some(Some(module));
            }
            "phase" => {
                let phase = decoder
                    .text()
                    .map_err(|_| case_error(index, "phase must be String"))?;
                let phase = match phase {
                    "next_session" => EvaluationPhase::NextSession,
                    "during_session" => EvaluationPhase::DuringSession,
                    _ => return Err(case_error(index, "unknown phase value")),
                };
                partial.phase = Some(phase);
            }
            "local_action" => {
                let raw = decoder
                    .u8()
                    .map_err(|_| case_error(index, "local_action must be u8"))?;
                partial.local_policy = Some(
                    LocalPolicyAction::from_u8(raw)
                        .ok_or_else(|| case_error(index, "local_action must be 0 or 1"))?,
                );
            }
            "peer_id" => {
                partial.peer_id = Some(DeviceId::from_bytes(
                    decoder
                        .bytes_exact::<16>()
                        .map_err(|_| case_error(index, "peer_id must be bstr 16"))?,
                ));
            }
            "audit_available" => {
                partial.audit_available = Some(
                    decoder
                        .bool()
                        .map_err(|_| case_error(index, "audit_available must be bool"))?,
                );
            }
            "entitlement" => {
                let value = decoder
                    .text()
                    .map_err(|_| case_error(index, "entitlement must be String"))?;
                let state = match value {
                    "valid" => EntitlementState::Valid,
                    "none" => EntitlementState::Absent,
                    "expired" => EntitlementState::Expired,
                    _ => return Err(case_error(index, "unknown entitlement value")),
                };
                partial.entitlement = Some(state);
            }
            "revocation" => {
                partial.revocation = Some(parse_revocation(decoder, index)?);
            }
            other => {
                return Err(case_error(index, format!("unknown state key {other}")));
            }
        }
    }

    let expected_result = decoder
        .u8()
        .map_err(|_| case_error(index, "expected result must be u8"))?;
    if expected_result > 1 {
        return Err(case_error(index, "expected result must be 0 or 1"));
    }
    let expected_reason = decoder
        .u8()
        .map_err(|_| case_error(index, "expected reason must be u8"))?;

    let phase = partial.phase.unwrap_or(EvaluationPhase::NextSession);
    if partial.module.is_none() && partial.phase.is_some() {
        return Err(case_error(
            index,
            "phase is only valid when module is present",
        ));
    }
    let module = partial.module.flatten();
    let payload = partial
        .payload
        .ok_or_else(|| case_error(index, "missing payload"))?;
    if module.is_none() && payload.len() != 1 {
        return Err(case_error(
            index,
            "payload must contain exactly one bundle when module is absent",
        ));
    }
    let stored = partial.stored.unwrap_or_default();
    let mut audiences = BTreeSet::new();
    for bundle in &stored {
        if !audiences.insert(*bundle.audience()) {
            return Err(case_error(
                index,
                "stored must contain at most one bundle per audience",
            ));
        }
    }
    Ok(BundleCase {
        now: partial
            .now
            .ok_or_else(|| case_error(index, "missing now"))?,
        org_id: partial
            .org_id
            .ok_or_else(|| case_error(index, "missing org_id"))?,
        device_id: partial
            .device_id
            .ok_or_else(|| case_error(index, "missing device_id"))?,
        audience: partial
            .audience
            .ok_or_else(|| case_error(index, "missing audience"))?,
        groups: partial
            .groups
            .ok_or_else(|| case_error(index, "missing groups"))?,
        last_version: partial
            .last_version
            .ok_or_else(|| case_error(index, "missing last_version"))?,
        last_versions: partial.last_versions,
        payload,
        stored,
        module,
        phase,
        local_policy: partial.local_policy.unwrap_or(LocalPolicyAction::Allow),
        peer_id: partial.peer_id,
        audit_available: partial.audit_available.unwrap_or(true),
        entitlement: partial.entitlement.unwrap_or(EntitlementState::Valid),
        revocation: partial.revocation.unwrap_or_default(),
        expected_result,
        expected_reason,
    })
}

fn parse_revocation(
    decoder: &mut Decoder<'_>,
    index: usize,
) -> Result<RevocationInput, FixtureError> {
    let len = decoder
        .map_len()
        .map_err(|_| case_error(index, "revocation must be a map"))?;
    let mut synced_at = None;
    let mut revoked_issuers = Vec::new();
    let mut revoked_device_keys = Vec::new();
    let mut prev: Option<Vec<u8>> = None;
    for _ in 0..len {
        let start = decoder.position();
        let key = decoder
            .text()
            .map_err(|_| case_error(index, "revocation keys must be text strings"))?
            .to_owned();
        let end = decoder.position();
        let raw = decoder
            .slice(start, end)
            .map_err(|_| case_error(index, "revocation key out of bounds"))?
            .to_vec();
        check_raw_key_order(prev.as_deref(), &raw)
            .map_err(|_| case_error(index, "revocation keys must be canonical and unique"))?;
        prev = Some(raw);
        match key.as_str() {
            "synced_at" => {
                synced_at = Some(
                    decoder
                        .uint()
                        .map_err(|_| case_error(index, "revocation synced_at must be u64"))?,
                );
            }
            "revoked_issuers" => {
                let count = decoder
                    .array_len()
                    .map_err(|_| case_error(index, "revoked_issuers must be an array"))?;
                for _ in 0..count {
                    revoked_issuers.push(KeyId::from_bytes(decoder.bytes_exact::<16>().map_err(
                        |_| case_error(index, "revoked_issuers entries must be bstr 16"),
                    )?));
                }
            }
            "revoked_device_keys" => {
                let count = decoder
                    .array_len()
                    .map_err(|_| case_error(index, "revoked_device_keys must be an array"))?;
                for _ in 0..count {
                    revoked_device_keys.push(DeviceId::from_bytes(
                        decoder.bytes_exact::<16>().map_err(|_| {
                            case_error(index, "revoked_device_keys entries must be bstr 16")
                        })?,
                    ));
                }
            }
            other => {
                return Err(case_error(index, format!("unknown revocation key {other}")));
            }
        }
    }
    let synced_at = synced_at.ok_or_else(|| case_error(index, "revocation requires synced_at"))?;
    Ok(RevocationInput {
        synced_at: Some(synced_at),
        revoked_issuers,
        revoked_device_keys,
    })
}

/// Result of one executed E-06 bundle corpus case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FixtureCaseResult {
    /// Zero-based entry index.
    pub index: usize,
    /// Expected result byte.
    pub expected_result: u8,
    /// Expected reason byte.
    pub expected_reason: u8,
    /// Actual result byte.
    pub actual_result: u8,
    /// Actual reason byte.
    pub actual_reason: u8,
}

impl FixtureCaseResult {
    /// Returns whether actual result and reason match the expected values.
    pub const fn passed(&self) -> bool {
        self.actual_result == self.expected_result && self.actual_reason == self.expected_reason
    }
}

struct FixedAdminChannel {
    org_id: OrgId,
    public_key: PublicKey,
}

impl AdminApprovalChannel for FixedAdminChannel {
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
        Some((self.org_id, self.public_key))
    }
}

fn fixture_pin(crypto: &impl PolicyFixtureCrypto, org_id: OrgId, public_key: PublicKey) -> OrgPin {
    pin_org_key_from_admin_channel(crypto, &FixedAdminChannel { org_id, public_key })
        .expect("fixture admin channel always approves")
}

fn execute_case(
    crypto: &impl PolicyFixtureCrypto,
    key_material: &KeyMaterial,
    case: &BundleCase,
    index: usize,
) -> Result<(u8, u8), FixtureError> {
    let pin = fixture_pin(crypto, case.org_id, *key_material.org_public_key());
    let context =
        PolicyVerifyContext::new(case.now, case.org_id, case.device_id, &case.groups, &pin);
    let mut workspace = PolicyWorkspace::new();
    if let Some(versions) = &case.last_versions {
        for (audience, version) in versions {
            workspace.set_version(*audience, *version);
        }
        if !versions.contains_key(&case.audience) {
            workspace.set_version(case.audience, case.last_version);
        }
    } else {
        workspace.set_version(case.audience, case.last_version);
    }
    for bundle in &case.stored {
        workspace.insert_stored(bundle.clone());
    }

    match &case.module {
        Some(module) => {
            let mut received_now = Vec::new();
            for payload in &case.payload {
                if let super::store::ReceiveOutcome::Accepted(verified) =
                    workspace.receive(crypto, &context, payload, &case.revocation)
                {
                    let audience = *verified.bundle().audience();
                    if !received_now.contains(&audience) {
                        received_now.push(audience);
                    }
                }
            }
            let request = PolicyEvaluationRequest {
                now: case.now,
                device_id: case.device_id,
                module,
                phase: case.phase,
                local_policy: case.local_policy,
                peer_id: case.peer_id,
                revocation: &case.revocation,
                audit: if case.audit_available {
                    AuditAvailability::Available
                } else {
                    AuditAvailability::Unavailable
                },
                entitlement: case.entitlement,
            };
            let result = workspace
                .evaluate(&request, &received_now)
                .map_err(|_| FixtureError::EvaluationFailed { index })?;
            Ok(match result.evaluation.decision {
                Decision::Deny { reason } => (1, reason.as_u8()),
                Decision::Allow { .. } => (0, ReasonCode::NO_REASON),
                // The E-06 expected-result map has no pending cell; treat a
                // pending start as not allowed with no denial reason.
                Decision::Pending { .. } => (1, ReasonCode::NO_REASON),
            })
        }
        None => {
            let payload = &case.payload[0];
            match workspace.receive(crypto, &context, payload, &case.revocation) {
                super::store::ReceiveOutcome::Accepted(_) => Ok((0, ReasonCode::NO_REASON)),
                super::store::ReceiveOutcome::Rejected(rejection) => {
                    Ok((1, rejection.fixture_reason()))
                }
            }
        }
    }
}

/// Runs an E-06 key-injection file and bundle corpus file.
pub fn run_bundle_corpus(
    crypto: &impl PolicyFixtureCrypto,
    key_file: &[u8],
    corpus: &[u8],
) -> Result<Vec<FixtureCaseResult>, FixtureError> {
    let key_material = load_key_material(crypto, key_file)?;
    let cases = parse_bundle_corpus(corpus)?;
    run_bundle_cases(crypto, &key_material, &cases)
}

/// Runs already-parsed bundle corpus cases with loaded key material.
pub fn run_bundle_cases(
    crypto: &impl PolicyFixtureCrypto,
    key_material: &KeyMaterial,
    cases: &[BundleCase],
) -> Result<Vec<FixtureCaseResult>, FixtureError> {
    let mut results = Vec::with_capacity(cases.len());
    for (index, case) in cases.iter().enumerate() {
        let (actual_result, actual_reason) = execute_case(crypto, key_material, case, index)?;
        results.push(FixtureCaseResult {
            index,
            expected_result: case.expected_result,
            expected_reason: case.expected_reason,
            actual_result,
            actual_reason,
        });
    }
    Ok(results)
}

/// Helper for fixture builders: derives a bundle issuer key ID from the org
/// public key.
pub fn fixture_issuer(crypto: &impl IdentityCrypto, public_key: &PublicKey) -> KeyId {
    derive_key_id(crypto, public_key)
}

/// Helper for fixture builders: signs a bundle body with an injected signing
/// port. Real adapters sign with Ed25519; tests can use a fixture signer.
pub fn sign_bundle<S>(bundle: &PolicyBundle, signer: &S) -> PolicyBundle
where
    S: Fn(&[u8]) -> Signature,
{
    let signature = signer(&bundle.signing_input());
    bundle.clone().with_signature(signature)
}
