//! Real SHA-256 and Ed25519 implementation of the pure identity port.

use airhand_module::identity::{IdentityCrypto, PublicKey, Signature};
use ed25519_dalek::{Signature as DalekSignature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};

/// Real SHA-256 and Ed25519 implementation for `airhand-module` verification
/// ports. The pure core never links this implementation.
#[derive(Clone, Copy, Debug, Default)]
pub struct Ed25519Crypto;

impl IdentityCrypto for Ed25519Crypto {
    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        Sha256::digest(input).into()
    }

    fn verify_ed25519(
        &self,
        public_key: &PublicKey,
        message: &[u8],
        signature: &Signature,
    ) -> bool {
        let Ok(verifying_key) = VerifyingKey::from_bytes(public_key.as_bytes()) else {
            return false;
        };
        let signature = DalekSignature::from_bytes(signature.as_bytes());
        verifying_key.verify_strict(message, &signature).is_ok()
    }
}

/// Signs `message` with `signing_key` and returns the core signature type.
pub(crate) fn sign_message(signing_key: &SigningKey, message: &[u8]) -> Signature {
    Signature::from_bytes(signing_key.sign(message).to_bytes())
}
