//! Managed desktop vault policy for first pairing and local vault use (#115).
//!
//! The only policy input is the MDM-managed file at [`POLICY_PATH`]:
//! `/Library/Managed Preferences/kr.co.klic.rete.vault.json`. It must be a
//! regular, non-symlink, root-owned file that is not group- or world-writable,
//! no larger than [`MAX_POLICY_BYTES`], and must match the strict version-1
//! schema `{"version":1,"revision":<positive integer>,"onePassword":bool,
//! "bitwarden":bool}`. A missing file means personal mode (both built-in
//! providers allowed); an invalid or unreadable file denies both. Unknown
//! provider names are always denied.
//!
//! Audit records are redacted and bounded: only closed enum tags for provider,
//! action and outcome are emitted through `tracing`; no paths, identifiers,
//! revisions or secret material can reach the log.

use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use serde::Deserialize;

mod audit_tags;
#[cfg(test)]
mod tests;

use audit_tags::{ActionTag, OutcomeTag, ProviderTag};

/// Exact managed policy location consulted by the desktop vault.
pub(crate) const POLICY_PATH: &str = "/Library/Managed Preferences/kr.co.klic.rete.vault.json";
/// Upper bound for the policy document; larger files are treated as invalid.
pub(crate) const MAX_POLICY_BYTES: u64 = 16 * 1024;

const GROUP_OR_WORLD_WRITE: u32 = 0o022;
const POLICY_VERSION: u32 = 1;
const AUDIT_TARGET: &str = "rete::vault::desktop_policy";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PolicyError {
    /// No policy file at all: personal (unmanaged) mode.
    Missing,
    /// Present but fails ownership, type, mode, size or schema checks.
    Invalid,
    /// Present but could not be opened or read consistently.
    Unreadable,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct PolicyDocument {
    version: u32,
    revision: u64,
    #[serde(rename = "onePassword")]
    one_password: bool,
    bitwarden: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Policy {
    one_password: bool,
    bitwarden: bool,
}

impl Policy {
    fn parse(bytes: &[u8]) -> Result<Self, PolicyError> {
        let document: PolicyDocument =
            serde_json::from_slice(bytes).map_err(|_| PolicyError::Invalid)?;
        if document.version != POLICY_VERSION || document.revision == 0 {
            return Err(PolicyError::Invalid);
        }
        Ok(Self {
            one_password: document.one_password,
            bitwarden: document.bitwarden,
        })
    }

    fn allows(self, provider: &str) -> bool {
        match provider {
            "onePassword" => self.one_password,
            "bitwarden" => self.bitwarden,
            _ => false,
        }
    }
}

/// Returns whether `provider` is permitted by the managed desktop policy.
///
/// Missing policy means personal mode and allows both built-in providers.
/// Invalid or unreadable policy denies both. Unknown providers are denied.
pub(crate) fn allowed(provider: &str) -> bool {
    decide(Path::new(POLICY_PATH), 0, provider)
}

fn decide(path: &Path, required_uid: u32, provider: &str) -> bool {
    if !matches!(provider, "onePassword" | "bitwarden") {
        return false;
    }
    match load_policy(path, required_uid) {
        Ok(policy) => policy.allows(provider),
        Err(PolicyError::Missing) => true,
        Err(PolicyError::Invalid | PolicyError::Unreadable) => false,
    }
}

/// Emits a bounded, redacted audit record for a desktop vault operation.
///
/// `provider`, `action` and `outcome` are mapped onto closed enum tags, so a
/// caller cannot leak paths, identifiers or secrets through the log line.
pub(crate) fn audit(provider: &str, action: &str, outcome: &str) {
    tracing::info!(
        target: AUDIT_TARGET,
        provider = ProviderTag::from_input(provider).as_str(),
        action = ActionTag::from_input(action).as_str(),
        outcome = OutcomeTag::from_input(outcome).as_str(),
        "desktop vault audit"
    );
}

fn validate_metadata(meta: &fs::Metadata, required_uid: u32) -> Result<(), PolicyError> {
    if !meta.file_type().is_file() {
        return Err(PolicyError::Invalid);
    }
    if meta.uid() != required_uid {
        return Err(PolicyError::Invalid);
    }
    if meta.mode() & GROUP_OR_WORLD_WRITE != 0 {
        return Err(PolicyError::Invalid);
    }
    if meta.len() > MAX_POLICY_BYTES {
        return Err(PolicyError::Invalid);
    }
    Ok(())
}

fn load_policy(path: &Path, required_uid: u32) -> Result<Policy, PolicyError> {
    let path_meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(PolicyError::Missing);
        }
        Err(_) => return Err(PolicyError::Unreadable),
    };
    validate_metadata(&path_meta, required_uid)?;

    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| PolicyError::Unreadable)?;
    let opened_meta = file.metadata().map_err(|_| PolicyError::Unreadable)?;
    validate_metadata(&opened_meta, required_uid)?;
    if opened_meta.dev() != path_meta.dev() || opened_meta.ino() != path_meta.ino() {
        return Err(PolicyError::Invalid);
    }

    let mut bytes = Vec::new();
    file.by_ref()
        .take(MAX_POLICY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| PolicyError::Unreadable)?;
    if bytes.len() as u64 > MAX_POLICY_BYTES {
        return Err(PolicyError::Invalid);
    }
    Policy::parse(&bytes)
}
