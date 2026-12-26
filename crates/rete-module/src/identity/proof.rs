//! Registration proof CBOR type, signature assembly and verification.
//!
//! Frozen format (PRD-3 9장):
//! `[org ID bstr 16, device ID bstr 16, device public key bstr 32, role u8
//! (0=host, 1=controller, 2=both), issued u64, expires u64, revocation ID
//! bstr 16, approval code hash bstr 32, group memberships [bstr 16],
//! signature bstr 64]`.
//!
//! The organization signature covers the first nine elements as a canonical
//! CBOR array, prefixed by `rete-register-v1`, `0x00`, and a u32 BE length.
//! Verification also accepts the legacy `airhand-register-v1` domain for one
//! major compatibility window; newly signed proofs use `rete-register-v1`.

use super::cbor::{Decoder, Encoder};
use super::crypto::IdentityCrypto;
use super::ids::{
    ApprovalCodeHash, DeviceId, GroupId, LEGACY_REGISTER_SIGNATURE_DOMAIN, OrgId, PublicKey,
    REGISTER_SIGNATURE_DOMAIN, RevocationId, Signature, derive_approval_code_hash,
    derive_device_id, signature_input,
};
use super::{IdentityError, OrgPin};

/// Device role encoded in the registration proof (`0=host`, `1=controller`,
/// `2=both`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DeviceRole {
    /// Host device role.
    Host,
    /// Controller device role.
    Controller,
    /// Both host and controller roles.
    Both,
}

impl DeviceRole {
    /// Decodes the role byte. Values other than 0, 1 or 2 are rejected.
    pub fn from_u8(value: u8) -> Result<Self, IdentityError> {
        match value {
            0 => Ok(Self::Host),
            1 => Ok(Self::Controller),
            2 => Ok(Self::Both),
            other => Err(IdentityError::InvalidRole(other)),
        }
    }

    /// Returns the wire role byte.
    pub const fn as_u8(self) -> u8 {
        match self {
            Self::Host => 0,
            Self::Controller => 1,
            Self::Both => 2,
        }
    }

    /// Returns whether this granted role satisfies `required`.
    pub const fn permits(self, required: DeviceRole) -> bool {
        match (self, required) {
            (Self::Both, _) => true,
            (Self::Host, Self::Host) => true,
            (Self::Controller, Self::Controller) => true,
            _ => false,
        }
    }
}

/// Decoded registration proof. This type is an unverified claim until
/// [`verify_registration_proof`] returns a [`VerifiedRegistration`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistrationProof {
    org_id: OrgId,
    device_id: DeviceId,
    device_public_key: PublicKey,
    role: DeviceRole,
    issued_at: u64,
    expires_at: u64,
    revocation_id: RevocationId,
    approval_code_hash: ApprovalCodeHash,
    groups: Vec<GroupId>,
    signature: Signature,
}

impl RegistrationProof {
    /// Builds a proof from its wire fields. The proof remains unverified until
    /// passed to [`verify_registration_proof`].
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        org_id: OrgId,
        device_id: DeviceId,
        device_public_key: PublicKey,
        role: DeviceRole,
        issued_at: u64,
        expires_at: u64,
        revocation_id: RevocationId,
        approval_code_hash: ApprovalCodeHash,
        groups: Vec<GroupId>,
        signature: Signature,
    ) -> Self {
        Self {
            org_id,
            device_id,
            device_public_key,
            role,
            issued_at,
            expires_at,
            revocation_id,
            approval_code_hash,
            groups,
            signature,
        }
    }

    /// Organization identifier.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Device identifier (first 16 bytes of SHA-256(device public key)).
    pub const fn device_id(&self) -> &DeviceId {
        &self.device_id
    }

    /// Device registration public key.
    pub const fn device_public_key(&self) -> &PublicKey {
        &self.device_public_key
    }

    /// Device role granted by the organization.
    pub const fn role(&self) -> DeviceRole {
        self.role
    }

    /// Proof issuance time (Unix seconds).
    pub const fn issued_at(&self) -> u64 {
        self.issued_at
    }

    /// Proof expiry time (Unix seconds).
    pub const fn expires_at(&self) -> u64 {
        self.expires_at
    }

    /// Revocation identifier checked against the revocation list.
    pub const fn revocation_id(&self) -> &RevocationId {
        &self.revocation_id
    }

    /// Approval-code hash bound into the proof.
    pub const fn approval_code_hash(&self) -> &ApprovalCodeHash {
        &self.approval_code_hash
    }

    /// Group memberships carried inside the organization signature. These are
    /// only trusted once the proof verifies; decision APIs take
    /// [`VerifiedRegistration`], not this unverified proof.
    pub fn groups(&self) -> &[GroupId] {
        &self.groups
    }

    /// Organization signature over the canonical proof body.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn encode_body(&self, encoder: &mut Encoder) {
        encoder.array(9);
        encoder.bytes(self.org_id.as_bytes());
        encoder.bytes(self.device_id.as_bytes());
        encoder.bytes(self.device_public_key.as_bytes());
        encoder.uint(u64::from(self.role.as_u8()));
        encoder.uint(self.issued_at);
        encoder.uint(self.expires_at);
        encoder.bytes(self.revocation_id.as_bytes());
        encoder.bytes(self.approval_code_hash.as_bytes());
        encoder.array(self.groups.len());
        for group in &self.groups {
            encoder.bytes(group.as_bytes());
        }
    }

    /// Returns the exact bytes the organization key signs: the domain prefix
    /// `rete-register-v1`, `0x00`, u32 BE length, and the canonical CBOR
    /// array of the first nine proof elements (signature excluded).
    pub fn signing_input(&self) -> Vec<u8> {
        self.signing_input_with_domain(REGISTER_SIGNATURE_DOMAIN)
    }

    /// Returns the exact signing input using an explicit domain string.
    ///
    /// New signatures use [`REGISTER_SIGNATURE_DOMAIN`]; this helper lets
    /// callers and compatibility tests construct the legacy
    /// `airhand-register-v1` input accepted for one major.
    pub fn signing_input_with_domain(&self, domain: &str) -> Vec<u8> {
        let mut encoder = Encoder::new();
        self.encode_body(&mut encoder);
        signature_input(domain, &encoder.into_bytes())
    }

    /// Encodes the full ten-element proof as canonical CBOR.
    pub fn to_cbor(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(10);
        encoder.bytes(self.org_id.as_bytes());
        encoder.bytes(self.device_id.as_bytes());
        encoder.bytes(self.device_public_key.as_bytes());
        encoder.uint(u64::from(self.role.as_u8()));
        encoder.uint(self.issued_at);
        encoder.uint(self.expires_at);
        encoder.bytes(self.revocation_id.as_bytes());
        encoder.bytes(self.approval_code_hash.as_bytes());
        encoder.array(self.groups.len());
        for group in &self.groups {
            encoder.bytes(group.as_bytes());
        }
        encoder.bytes(self.signature.as_bytes());
        encoder.into_bytes()
    }

    /// Decodes a registration proof from canonical CBOR.
    ///
    /// Rejects non-canonical integers or lengths, indefinite lengths, trailing
    /// bytes, wrong arity, wrong field sizes and unknown role bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, IdentityError> {
        let mut decoder = Decoder::new(bytes);
        decoder.array(10)?;
        let org_id = OrgId::from_bytes(decoder.bytes_exact::<16>()?);
        let device_id = DeviceId::from_bytes(decoder.bytes_exact::<16>()?);
        let device_public_key = PublicKey::from_bytes(decoder.bytes_exact::<32>()?);
        let role = DeviceRole::from_u8(decoder.u8()?)?;
        let issued_at = decoder.uint()?;
        let expires_at = decoder.uint()?;
        let revocation_id = RevocationId::from_bytes(decoder.bytes_exact::<16>()?);
        let approval_code_hash = ApprovalCodeHash::from_bytes(decoder.bytes_exact::<32>()?);
        let group_count = decoder.array_len()?;
        let mut groups = Vec::new();
        for _ in 0..group_count {
            groups.push(GroupId::from_bytes(decoder.bytes_exact::<16>()?));
        }
        let signature = Signature::from_bytes(decoder.bytes_exact::<64>()?);
        decoder.finish()?;
        Ok(Self {
            org_id,
            device_id,
            device_public_key,
            role,
            issued_at,
            expires_at,
            revocation_id,
            approval_code_hash,
            groups,
            signature,
        })
    }
}

/// Inputs to registration-proof verification.
#[derive(Debug, Clone, Copy)]
pub struct RegistrationVerifyContext<'a> {
    /// Current UNIX time in seconds.
    pub now: u64,
    /// Organization key pinned through the administrator approval channel.
    /// `None` rejects with [`IdentityError::TofuForbidden`].
    pub pin: Option<&'a OrgPin>,
    /// Approval-code original issued by the verifier, supplied only at
    /// registration time. After registration the original is discarded and
    /// this is `None`; the hash alone is never used to reconstruct the code.
    pub expected_approval_code: Option<&'a [u8]>,
}

/// Registration proof that passed organization-pin, signature, validity,
/// device-ID and approval-code checks.
///
/// The struct has no public constructor: only [`verify_registration_proof`]
/// produces it. Group membership and server authentication take this type, so
/// a self-claimed group list cannot be passed as input at the type level.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRegistration {
    org_id: OrgId,
    device_id: DeviceId,
    device_public_key: PublicKey,
    role: DeviceRole,
    issued_at: u64,
    expires_at: u64,
    revocation_id: RevocationId,
    approval_code_hash: ApprovalCodeHash,
    groups: Vec<GroupId>,
    signature: Signature,
}

impl VerifiedRegistration {
    /// Organization identifier.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Verified device identifier.
    pub const fn device_id(&self) -> &DeviceId {
        &self.device_id
    }

    /// Device registration public key.
    pub const fn device_public_key(&self) -> &PublicKey {
        &self.device_public_key
    }

    /// Organization-signed device role.
    pub const fn role(&self) -> DeviceRole {
        self.role
    }

    /// Proof issuance time (Unix seconds).
    pub const fn issued_at(&self) -> u64 {
        self.issued_at
    }

    /// Proof expiry time (Unix seconds).
    pub const fn expires_at(&self) -> u64 {
        self.expires_at
    }

    /// Revocation identifier from the proof.
    pub const fn revocation_id(&self) -> &RevocationId {
        &self.revocation_id
    }

    /// Approval-code hash from the proof.
    pub const fn approval_code_hash(&self) -> &ApprovalCodeHash {
        &self.approval_code_hash
    }

    /// Organization-signed group memberships.
    pub fn groups(&self) -> &[GroupId] {
        &self.groups
    }

    /// Organization signature that was verified.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }
}

/// Organization-guaranteed group membership view.
///
/// Can only be created from a [`VerifiedRegistration`], so self-claimed group
/// lists cannot be turned into membership input at the type level.
///
/// ```compile_fail
/// use rete_module::identity::{GroupId, group_membership};
///
/// // A self-claimed list is not a VerifiedRegistration.
/// let claimed: Vec<GroupId> = vec![GroupId::from_bytes([0u8; 16])];
/// let _membership = group_membership(&claimed);
/// ```
#[derive(Debug, Clone, Copy)]
pub struct GroupMembership<'a> {
    registration: &'a VerifiedRegistration,
}

impl<'a> GroupMembership<'a> {
    /// Returns whether the organization-signed proof includes `group`.
    pub fn contains(&self, group: &GroupId) -> bool {
        self.registration.groups.contains(group)
    }

    /// Returns all organization-signed groups.
    pub fn groups(&self) -> &'a [GroupId] {
        &self.registration.groups
    }

    /// Number of organization-signed groups.
    pub fn len(&self) -> usize {
        self.registration.groups.len()
    }

    /// Returns whether the organization-signed group list is empty.
    pub fn is_empty(&self) -> bool {
        self.registration.groups.is_empty()
    }
}

/// Returns the organization-guaranteed group membership of a verified
/// registration. Self-claimed group lists do not type-check here.
pub fn group_membership(verified: &VerifiedRegistration) -> GroupMembership<'_> {
    GroupMembership {
        registration: verified,
    }
}

/// Verifies a decoded registration proof against the pinned organization key.
///
/// Checks, in order: pin presence (TOFU forbidden), organization match,
/// validity window, device ID derivation, optional approval-code original, and
/// the organization signature over the `rete-register-v1` signing input
/// (legacy `airhand-register-v1` signatures are accepted for one major).
pub fn verify_registration_proof(
    crypto: &impl IdentityCrypto,
    proof: RegistrationProof,
    context: &RegistrationVerifyContext<'_>,
) -> Result<VerifiedRegistration, IdentityError> {
    let pin = context.pin.ok_or(IdentityError::TofuForbidden)?;
    if pin.org_id() != proof.org_id() {
        return Err(IdentityError::PinOrgMismatch);
    }
    if proof.issued_at() > proof.expires_at() {
        return Err(IdentityError::InvalidValidityWindow);
    }
    if context.now < proof.issued_at() {
        return Err(IdentityError::ProofNotYetValid);
    }
    if context.now > proof.expires_at() {
        return Err(IdentityError::ProofExpired);
    }
    let derived_device_id = derive_device_id(crypto, proof.device_public_key());
    if derived_device_id != *proof.device_id() {
        return Err(IdentityError::DeviceIdMismatch);
    }
    if let Some(code) = context.expected_approval_code {
        let expected =
            derive_approval_code_hash(crypto, proof.org_id(), proof.device_public_key(), code);
        if expected != *proof.approval_code_hash() {
            return Err(IdentityError::ApprovalCodeMismatch);
        }
    }
    let primary_input = proof.signing_input();
    let legacy_input = proof.signing_input_with_domain(LEGACY_REGISTER_SIGNATURE_DOMAIN);
    if !crypto.verify_ed25519(pin.public_key(), &primary_input, proof.signature())
        && !crypto.verify_ed25519(pin.public_key(), &legacy_input, proof.signature())
    {
        return Err(IdentityError::InvalidSignature);
    }
    Ok(VerifiedRegistration {
        org_id: *proof.org_id(),
        device_id: *proof.device_id(),
        device_public_key: *proof.device_public_key(),
        role: proof.role(),
        issued_at: proof.issued_at(),
        expires_at: proof.expires_at(),
        revocation_id: *proof.revocation_id(),
        approval_code_hash: *proof.approval_code_hash(),
        groups: proof.groups().to_vec(),
        signature: *proof.signature(),
    })
}

/// Decodes canonical CBOR proof bytes and verifies them.
pub fn verify_registration_proof_cbor(
    crypto: &impl IdentityCrypto,
    proof_cbor: &[u8],
    context: &RegistrationVerifyContext<'_>,
) -> Result<VerifiedRegistration, IdentityError> {
    let proof = RegistrationProof::from_cbor(proof_cbor)?;
    verify_registration_proof(crypto, proof, context)
}
