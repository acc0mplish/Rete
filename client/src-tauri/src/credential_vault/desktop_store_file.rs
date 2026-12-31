//! File-backed reference store for the desktop credential vault.
//!
//! Only non-secret references live here, keyed by an exact saved device
//! (`server` + six-digit `code`). The sibling JSON file is parsed strictly
//! with unknown fields rejected, validated through the compiled provider
//! bindings on every read, and written atomically with owner-only 0600
//! permissions. Invalid contents fail closed.

use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::Binding;

pub(super) const OFF: &str = "off";
pub(super) const ONE_PASSWORD: &str = "onePassword";
pub(super) const BITWARDEN: &str = "bitwarden";
pub(super) const MAX_BINDINGS: usize = 50;

const STORE_FILE: &str = "vault.json";
const MAX_STORE_BYTES: usize = 128 * 1024;
const VERSION: u32 = 1;

#[cfg(not(all(feature = "vault-one-password", feature = "vault-bitwarden")))]
use super::super::MAX_IDENTIFIER_BYTES;

pub(super) struct Entry {
    pub(super) server: String,
    pub(super) code: String,
    pub(super) binding: Binding,
}

pub(super) struct State {
    pub(super) selected: String,
    pub(super) entries: Vec<Entry>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            selected: OFF.to_owned(),
            entries: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileRecord {
    version: u32,
    selected: String,
    bindings: Vec<FileBinding>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FileBinding {
    server: String,
    code: String,
    provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault_id: Option<String>,
    item_id: String,
}

pub(super) fn valid_provider(provider: &str) -> bool {
    provider == ONE_PASSWORD || provider == BITWARDEN
}

pub(super) fn compiled(provider: &str) -> bool {
    if provider == ONE_PASSWORD {
        cfg!(feature = "vault-one-password")
    } else if provider == BITWARDEN {
        cfg!(feature = "vault-bitwarden")
    } else {
        false
    }
}

pub(super) fn compiled_providers() -> Vec<&'static str> {
    let mut providers = Vec::new();
    #[cfg(feature = "vault-one-password")]
    providers.push(ONE_PASSWORD);
    #[cfg(feature = "vault-bitwarden")]
    providers.push(BITWARDEN);
    providers
}

#[cfg(feature = "vault-one-password")]
fn one_password_valid(vault_id: Option<&str>, item_id: &str) -> bool {
    vault_id.is_some_and(|vault| super::super::OnePasswordBinding::new(vault, item_id).is_ok())
}

#[cfg(not(feature = "vault-one-password"))]
fn one_password_valid(vault_id: Option<&str>, item_id: &str) -> bool {
    vault_id.is_some_and(|vault| loose_id(vault) && loose_id(item_id))
}

#[cfg(feature = "vault-bitwarden")]
fn bitwarden_valid(vault_id: Option<&str>, item_id: &str) -> bool {
    vault_id.is_none() && super::super::BitwardenBinding::new(item_id).is_ok()
}

#[cfg(not(feature = "vault-bitwarden"))]
fn bitwarden_valid(vault_id: Option<&str>, item_id: &str) -> bool {
    vault_id.is_none() && loose_id(item_id)
}

#[cfg(not(all(feature = "vault-one-password", feature = "vault-bitwarden")))]
fn loose_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_IDENTIFIER_BYTES
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(super) fn reference_valid(provider: &str, vault_id: Option<&str>, item_id: &str) -> bool {
    if provider == ONE_PASSWORD {
        one_password_valid(vault_id, item_id)
    } else if provider == BITWARDEN {
        bitwarden_valid(vault_id, item_id)
    } else {
        false
    }
}

pub(super) fn valid_target(server: &str, code: &str) -> bool {
    !server.is_empty()
        && server.len() <= 512
        && !server.chars().any(char::is_control)
        && crate::devices::valid_code(code)
}

/// Matches exactly one saved device on the exact `server` and `code` only
/// when it has neither a host pin, a resume token, nor auto privacy;
/// first pairing never ignores pins and rejects duplicate matches.
pub(super) fn saved_device(server: &str, code: &str) -> bool {
    let mut matches = crate::devices::load()
        .into_iter()
        .filter(|device| device.server == server && device.code == code);
    let Some(device) = matches.next() else {
        return false;
    };
    device.host_key.is_none()
        && device.resume.is_none()
        && !device.auto_privacy
        && matches.next().is_none()
}

fn store_path() -> Option<PathBuf> {
    crate::config::path().map(|path| path.with_file_name(STORE_FILE))
}

pub(super) fn load_state() -> Result<State, &'static str> {
    let Some(path) = store_path() else {
        return Ok(State::default());
    };
    let Some(text) = read_store(&path)? else {
        return Ok(State::default());
    };
    parse_state(&text)
}

fn read_store(path: &Path) -> Result<Option<String>, &'static str> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(super::ERR_FAILED),
    };
    let metadata = file.metadata().map_err(|_| super::ERR_FAILED)?;
    if !metadata.file_type().is_file()
        || (metadata.mode() & 0o7777) != 0o600
        || metadata.nlink() != 1
        || metadata.len() > MAX_STORE_BYTES as u64
    {
        return Err(super::ERR_FAILED);
    }
    let mut bytes = Vec::new();
    let mut limited = file.take(MAX_STORE_BYTES as u64 + 1);
    limited
        .read_to_end(&mut bytes)
        .map_err(|_| super::ERR_FAILED)?;
    if bytes.len() > MAX_STORE_BYTES {
        return Err(super::ERR_FAILED);
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| super::ERR_FAILED)
}

fn parse_state(text: &str) -> Result<State, &'static str> {
    let record: FileRecord = serde_json::from_str(text).map_err(|_| super::ERR_FAILED)?;
    if record.version != VERSION
        || record.bindings.len() > MAX_BINDINGS
        || !(record.selected == OFF || valid_provider(&record.selected))
    {
        return Err(super::ERR_FAILED);
    }
    let mut entries: Vec<Entry> = Vec::with_capacity(record.bindings.len());
    for item in record.bindings {
        let valid = valid_target(&item.server, &item.code)
            && reference_valid(&item.provider, item.vault_id.as_deref(), &item.item_id)
            && !entries
                .iter()
                .any(|entry| entry.server == item.server && entry.code == item.code);
        if !valid {
            return Err(super::ERR_FAILED);
        }
        entries.push(Entry {
            server: item.server,
            code: item.code,
            binding: Binding {
                provider: item.provider,
                vault_id: item.vault_id,
                item_id: item.item_id,
            },
        });
    }
    Ok(State {
        selected: record.selected,
        entries,
    })
}

pub(super) fn write_state(state: &State) -> Result<(), &'static str> {
    let path = store_path().ok_or(super::ERR_FAILED)?;
    let bindings: Vec<FileBinding> = state
        .entries
        .iter()
        .map(|entry| FileBinding {
            server: entry.server.clone(),
            code: entry.code.clone(),
            provider: entry.binding.provider.clone(),
            vault_id: entry.binding.vault_id.clone(),
            item_id: entry.binding.item_id.clone(),
        })
        .collect();
    let record = FileRecord {
        version: VERSION,
        selected: state.selected.clone(),
        bindings,
    };
    let bytes = serde_json::to_vec(&record).map_err(|_| super::ERR_FAILED)?;
    crate::config::write_atomic(&path, &bytes).map_err(|_| super::ERR_FAILED)
}
