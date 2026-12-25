//! Offline token file verification.
//!
//! The token file is the raw canonical CBOR product token (no wrapper and no
//! trailing bytes). Verification reads only local files and supplied trusted
//! issuer keys; it never contacts a server (no phone-home). A missing or
//! empty file maps to `Absent(NoToken)`. Files larger than
//! [`MAX_TOKEN_FILE_BYTES`] are treated as malformed absent tokens.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use airhand_module::adapter::EntitlementAdapter;
use airhand_module::decision::EntitlementState;
use airhand_module::entitlement::{
    AbsentReason, EntitlementVerdict, EntitlementVerifyContext, TrustedIssuer, verify_token,
};
use airhand_module::identity::IdentityCrypto;

use crate::crypto::Ed25519Crypto;

/// Maximum accepted token file size in bytes.
pub const MAX_TOKEN_FILE_BYTES: u64 = 4 * 1024;

/// Token file read failure.
#[derive(Debug, thiserror::Error)]
pub enum TokenFileError {
    /// The file exists but could not be read.
    #[error("failed to read product token file: {0}")]
    Io(#[from] io::Error),
}

/// Verifies a product token file offline using the real Ed25519 adapter.
///
/// A missing file is a successful `Absent(NoToken)` verdict; other IO errors
/// are returned.
pub fn verify_token_file(
    path: &Path,
    context: &EntitlementVerifyContext,
    trusted_issuers: &[TrustedIssuer],
) -> Result<EntitlementVerdict, TokenFileError> {
    verify_token_file_with_crypto(&Ed25519Crypto, path, context, trusted_issuers)
}

/// Verifies a product token file offline with an explicit crypto port.
///
/// The pure core test fixture can use this function without the real Ed25519
/// adapter. Production callers use [`verify_token_file`].
pub fn verify_token_file_with_crypto<C: IdentityCrypto>(
    crypto: &C,
    path: &Path,
    context: &EntitlementVerifyContext,
    trusted_issuers: &[TrustedIssuer],
) -> Result<EntitlementVerdict, TokenFileError> {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(EntitlementVerdict::Absent(AbsentReason::NoToken));
        }
        Err(error) => return Err(TokenFileError::Io(error)),
    };
    if !metadata.is_file() {
        return Err(TokenFileError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "product token path is not a regular file",
        )));
    }
    if metadata.len() > MAX_TOKEN_FILE_BYTES {
        return Ok(EntitlementVerdict::Absent(AbsentReason::InvalidToken));
    }
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(EntitlementVerdict::Absent(AbsentReason::NoToken));
        }
        Err(error) => return Err(TokenFileError::Io(error)),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(TokenFileError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "product token path is not a regular file",
        )));
    }
    if metadata.len() > MAX_TOKEN_FILE_BYTES {
        return Ok(EntitlementVerdict::Absent(AbsentReason::InvalidToken));
    }
    let mut bytes = Vec::new();
    file.take(MAX_TOKEN_FILE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_TOKEN_FILE_BYTES {
        return Ok(EntitlementVerdict::Absent(AbsentReason::InvalidToken));
    }
    Ok(verify_token(
        crypto,
        Some(bytes.as_slice()),
        context,
        trusted_issuers,
    ))
}

/// Verified entitlement result ready for the decision-input adapter port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedEntitlement {
    /// Offline verification verdict.
    pub verdict: EntitlementVerdict,
}

impl VerifiedEntitlement {
    /// Wraps a verdict as a decision input.
    pub const fn new(verdict: EntitlementVerdict) -> Self {
        Self { verdict }
    }

    /// Returns the three-state fourth-layer decision input.
    pub const fn state(&self) -> EntitlementState {
        self.verdict.state()
    }
}

impl EntitlementAdapter for VerifiedEntitlement {
    type EntitlementState = EntitlementState;

    fn entitlement_state(&self) -> Self::EntitlementState {
        self.verdict.state()
    }
}
