//! Local `ui.branding` product token signer helper.
//!
//! This is the M4 fixture/issuance helper: it signs tokens locally from a
//! supplied Ed25519 seed. Hosted issuance, accounts, billing and sales units
//! remain product decisions (PRD-rest chapter 20) and are not implemented by
//! this helper.

use airhand_module::entitlement::{
    ProductToken, ProductTokenDraft, TokenError, TokenTarget, TrustedIssuer,
};
use airhand_module::identity::{KeyId, PublicKey, Signature, derive_key_id};
use ed25519_dalek::SigningKey;

use crate::crypto::{Ed25519Crypto, sign_message};

/// Local Ed25519 signer for `ui.branding` product tokens.
pub struct TokenSigner {
    signing_key: SigningKey,
}

impl TokenSigner {
    /// Creates a signer from a 32-byte Ed25519 seed.
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self {
            signing_key: SigningKey::from_bytes(&seed),
        }
    }

    /// Returns the issuer public key.
    pub fn public_key(&self) -> PublicKey {
        PublicKey::from_bytes(self.signing_key.verifying_key().to_bytes())
    }

    /// Returns the issuer key ID (first 16 bytes of SHA-256 of the public key).
    pub fn key_id(&self) -> KeyId {
        derive_key_id(&Ed25519Crypto, &self.public_key())
    }

    /// Returns the trusted issuer entry to pass to offline verification.
    pub fn trusted_issuer(&self) -> TrustedIssuer {
        TrustedIssuer::new(&Ed25519Crypto, self.public_key())
    }

    /// Signs arbitrary bytes with the issuer key.
    pub fn sign_bytes(&self, message: &[u8]) -> Signature {
        sign_message(&self.signing_key, message)
    }

    /// Issues a signed `ui.branding` token for an organization or device.
    pub fn issue_ui_branding(
        &self,
        target: TokenTarget,
        issued: u64,
        expires: u64,
    ) -> Result<ProductToken, TokenError> {
        let draft = ProductTokenDraft::ui_branding(target, issued, expires, self.key_id())?;
        let signature = self.sign_bytes(&draft.signing_input());
        Ok(draft.finish(signature))
    }
}
