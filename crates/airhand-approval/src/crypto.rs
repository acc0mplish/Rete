//! Reference Ed25519/SHA-256 adapter for the pure identity port and the
//! device-key signing and polling nonce ports.

use airhand_module::identity::{IdentityCrypto, PublicKey, Signature};
use ed25519_dalek::{Signature as DalekSignature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};

use crate::error::SignerError;

/// Real SHA-256 and Ed25519 implementation of the pure identity port.
///
/// The pure core `airhand-module` never links this implementation; it only
/// assembles signing inputs and asks [`IdentityCrypto`] for hashes and
/// signature verdicts.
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

/// Port for signing messages with the host device registration key.
///
/// The private key stays in the host adapter (platform secure storage where
/// available); the channel only asks for signatures over the exact signing
/// inputs it assembles.
pub trait DeviceKeySigner {
    /// Signs `message` with the device registration key.
    fn sign(&self, message: &[u8]) -> Result<Signature, SignerError>;
}

/// Port supplying a fresh 128-bit polling nonce for each poll request.
///
/// Production adapters must supply unpredictable nonces from a CSPRNG. The
/// server-side replay guard rejects reuse inside the 60-second window.
pub trait PollNonceSource {
    /// Returns the next polling nonce.
    fn next_nonce(&mut self) -> [u8; 16];
}

/// In-memory Ed25519 signer for fixtures and reference adapters.
///
/// Platform secure storage should implement [`DeviceKeySigner`] directly
/// instead of copying a seed into this type.
pub struct Ed25519Signer {
    key: SigningKey,
}

impl Ed25519Signer {
    /// Creates a signer from a 32-byte Ed25519 seed.
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self {
            key: SigningKey::from_bytes(&seed),
        }
    }

    /// Returns the Ed25519 public key derived from the seed.
    pub fn public_key(&self) -> PublicKey {
        PublicKey::from_bytes(self.key.verifying_key().to_bytes())
    }

    /// Signs `message` and returns the core signature type.
    pub fn sign_message(&self, message: &[u8]) -> Signature {
        Signature::from_bytes(self.key.sign(message).to_bytes())
    }
}

impl DeviceKeySigner for Ed25519Signer {
    fn sign(&self, message: &[u8]) -> Result<Signature, SignerError> {
        Ok(self.sign_message(message))
    }
}
