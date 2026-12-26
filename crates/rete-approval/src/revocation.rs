//! Admin approver-key revocation list verification and version tracking
//! (PRD-1 section 6, PRD-3 section 9).
//!
//! Wire format: canonical CBOR array
//! `[issued u64, monotonic version u64, [approver key ID bstr 16], signature
//! bstr 64]`. Entries are canonical only when sorted in byte order without
//! duplicates. The organization key signs the canonical array of the first
//! three elements under domain `rete-revocation-v1` (legacy
//! `airhand-revocation-v1` accepted for one major).
//!
//! A higher version supersedes a lower one; a lower or conflicting same-version
//! list is rejected, a future `issued` timestamp is rejected, and a list older
//! than 72 hours causes remote approval to be refused.
//!
//! [`RevocationTracker::export_state`] and [`RevocationTracker::restore_state`]
//! persist the accepted list so the monotonic version survives a restart. The
//! restored state is signature-verified under the pinned organization key.

use rete_audit::cbor::{Value, decode_canonical};
use rete_module::identity::{
    IdentityCrypto, KeyId, OrgPin, REVOCATION_MAX_STALE_SECS as IDENTITY_REVOCATION_MAX_STALE_SECS,
    Signature,
};

use crate::codec::{
    decode_array_shape, encode_value, exact_bytes, signing_input_for_items, unsigned,
    verify_ed25519_with_domains,
};
use crate::error::ApprovalError;
use crate::{LEGACY_REVOCATION_SIGNATURE_DOMAIN, REVOCATION_SIGNATURE_DOMAIN};

/// Frozen revocation-list stale limit (72 hours, in seconds).
pub const REVOCATION_MAX_STALE_SECS: u64 = IDENTITY_REVOCATION_MAX_STALE_SECS;

/// Unverified approver-key revocation list carried in every polling response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminRevocationList {
    issued_at: u64,
    version: u64,
    entries: Vec<KeyId>,
    signature: Signature,
}

impl AdminRevocationList {
    /// Builds a list, sorting and deduplicating entries into canonical order.
    pub fn new(
        issued_at: u64,
        version: u64,
        mut entries: Vec<KeyId>,
        signature: Signature,
    ) -> Self {
        entries.sort_unstable();
        entries.dedup();
        Self {
            issued_at,
            version,
            entries,
            signature,
        }
    }

    /// List issuance instant in Unix seconds.
    pub const fn issued_at(&self) -> u64 {
        self.issued_at
    }

    /// Monotonic list version.
    pub const fn version(&self) -> u64 {
        self.version
    }

    /// Canonical sorted approver key IDs without duplicates.
    pub fn entries(&self) -> &[KeyId] {
        &self.entries
    }

    /// Organization signature bytes.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn body_values(&self) -> Vec<Value> {
        vec![
            Value::Unsigned(self.issued_at),
            Value::Unsigned(self.version),
            Value::Array(
                self.entries
                    .iter()
                    .map(|entry| Value::Bytes(entry.as_bytes().to_vec()))
                    .collect(),
            ),
        ]
    }

    /// Returns the exact signing input: domain `rete-revocation-v1`,
    /// `0x00`, u32 BE length, and the canonical three-element body array.
    pub fn signing_input(&self) -> Result<Vec<u8>, ApprovalError> {
        self.signing_input_with_domain(REVOCATION_SIGNATURE_DOMAIN)
    }

    /// Returns the signing input using an explicit domain string.
    pub fn signing_input_with_domain(&self, domain: &str) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(domain, self.body_values())
    }

    pub(crate) fn to_value(&self) -> Value {
        let mut items = self.body_values();
        items.push(Value::Bytes(self.signature.as_bytes().to_vec()));
        Value::Array(items)
    }

    /// Encodes the full four-element list as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        encode_value(&self.to_value())
    }

    /// Decodes a revocation list from a canonical CBOR value node.
    pub(crate) fn from_value(value: &Value) -> Result<Self, ApprovalError> {
        let items = decode_array_shape(value, 4, "revocation list must be a 4-element array")?;
        let issued_at = unsigned(&items[0], "revocation issued_at")?;
        let version = unsigned(&items[1], "revocation version")?;
        let entry_values = match &items[2] {
            Value::Array(entries) => entries,
            _ => {
                return Err(ApprovalError::Shape("revocation entries must be an array"));
            }
        };
        let mut entries = Vec::with_capacity(entry_values.len());
        for entry in entry_values {
            entries.push(KeyId::from_bytes(exact_bytes::<16>(
                entry,
                "revocation approver key id",
            )?));
        }
        if entries.windows(2).any(|pair| pair[0] >= pair[1]) {
            return Err(ApprovalError::RevocationListNotCanonical);
        }
        let signature =
            Signature::from_bytes(exact_bytes::<64>(&items[3], "revocation signature")?);
        Ok(Self {
            issued_at,
            version,
            entries,
            signature,
        })
    }

    /// Decodes a revocation list from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        Self::from_value(&value)
    }
}

/// Verified revocation list accepted at a specific instant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedAdminRevocationList {
    list: AdminRevocationList,
    age_secs: u64,
}

impl VerifiedAdminRevocationList {
    /// Underlying canonical list.
    pub const fn list(&self) -> &AdminRevocationList {
        &self.list
    }

    /// List issuance instant in Unix seconds.
    pub const fn issued_at(&self) -> u64 {
        self.list.issued_at()
    }

    /// Accepted monotonic list version.
    pub const fn version(&self) -> u64 {
        self.list.version()
    }

    /// Age of the list at acceptance (`now - issued_at`).
    pub const fn age_secs(&self) -> u64 {
        self.age_secs
    }

    /// Canonical sorted approver key IDs.
    pub fn entries(&self) -> &[KeyId] {
        self.list.entries()
    }

    /// Returns whether `approver_key_id` appears in the list.
    pub fn is_revoked(&self, approver_key_id: &KeyId) -> bool {
        self.entries().binary_search(approver_key_id).is_ok()
    }
}

/// Tracks the last accepted revocation list version for one approval channel.
#[derive(Clone, Debug, Default)]
pub struct RevocationTracker {
    last_version: Option<u64>,
    last_list: Option<AdminRevocationList>,
}

impl RevocationTracker {
    /// Creates an empty tracker with no accepted list yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the last accepted monotonic version, if any.
    pub const fn last_version(&self) -> Option<u64> {
        self.last_version
    }

    /// Verifies and accepts a revocation list received at `now`.
    ///
    /// Checks the organization signature under `pin`, rejects a future
    /// `issued_at`, rejects a list older than 72 hours, rejects a lower version
    /// (replay), accepts the same version only when its issuance instant and
    /// entries are identical, and stores a strictly higher version.
    pub fn accept(
        &mut self,
        list: AdminRevocationList,
        crypto: &impl IdentityCrypto,
        pin: &OrgPin,
        now: u64,
    ) -> Result<VerifiedAdminRevocationList, ApprovalError> {
        let signing_input = list.signing_input()?;
        let legacy_input = list.signing_input_with_domain(LEGACY_REVOCATION_SIGNATURE_DOMAIN)?;
        if !verify_ed25519_with_domains(
            crypto,
            pin.public_key(),
            &signing_input,
            &legacy_input,
            list.signature(),
        ) {
            return Err(ApprovalError::InvalidSignature {
                what: "revocation list",
            });
        }
        if now < list.issued_at() {
            return Err(ApprovalError::RevocationFutureIssued {
                issued_at: list.issued_at(),
                now,
            });
        }
        let age_secs = now - list.issued_at();
        if age_secs > REVOCATION_MAX_STALE_SECS {
            return Err(ApprovalError::RevocationStale {
                issued_at: list.issued_at(),
                now,
                age_secs,
                max_age_secs: REVOCATION_MAX_STALE_SECS,
            });
        }
        match self.last_version {
            Some(last_version) if list.version() < last_version => {
                return Err(ApprovalError::RevocationVersionReplay {
                    version: list.version(),
                    last_version,
                });
            }
            Some(last_version) if list.version() == last_version => {
                let stored = self
                    .last_list
                    .as_ref()
                    .expect("last version implies a stored list");
                if stored.issued_at() != list.issued_at() || stored.entries() != list.entries() {
                    return Err(ApprovalError::RevocationVersionConflict {
                        version: list.version(),
                    });
                }
            }
            _ => {
                self.last_version = Some(list.version());
                self.last_list = Some(list.clone());
            }
        }
        Ok(VerifiedAdminRevocationList { list, age_secs })
    }

    /// Exports the accepted revocation state for restart persistence.
    ///
    /// An empty tracker exports canonical CBOR `null`; a tracker with an
    /// accepted list exports that list's canonical CBOR array
    /// `[issued, version, [key IDs], signature]`.
    pub fn export_state(&self) -> Result<Vec<u8>, ApprovalError> {
        match &self.last_list {
            Some(list) => list.to_cbor(),
            None => encode_value(&Value::Null),
        }
    }

    /// Restores a tracker exported by [`RevocationTracker::export_state`].
    ///
    /// `null` restores an empty tracker. A list state must be canonical CBOR,
    /// pass the revocation-list shape/canonical-entry checks and verify its
    /// organization signature under `pin`; a tampered or wrong-organization
    /// state is rejected. Freshness is checked again on the next poll.
    pub fn restore_state(
        crypto: &impl IdentityCrypto,
        pin: &OrgPin,
        state: &[u8],
    ) -> Result<Self, ApprovalError> {
        let value = decode_canonical(state).map_err(ApprovalError::Cbor)?;
        match value {
            Value::Null => Ok(Self::new()),
            value => {
                let list = AdminRevocationList::from_value(&value)?;
                let signing_input = list.signing_input()?;
                let legacy_input =
                    list.signing_input_with_domain(LEGACY_REVOCATION_SIGNATURE_DOMAIN)?;
                if !verify_ed25519_with_domains(
                    crypto,
                    pin.public_key(),
                    &signing_input,
                    &legacy_input,
                    list.signature(),
                ) {
                    return Err(ApprovalError::InvalidSignature {
                        what: "revocation list",
                    });
                }
                let last_version = list.version();
                Ok(Self {
                    last_version: Some(last_version),
                    last_list: Some(list),
                })
            }
        }
    }

    /// Returns whether `approver_key_id` is listed in the last accepted list.
    pub fn is_revoked(&self, approver_key_id: &KeyId) -> bool {
        self.last_list
            .as_ref()
            .is_some_and(|list| list.entries().binary_search(approver_key_id).is_ok())
    }
}
