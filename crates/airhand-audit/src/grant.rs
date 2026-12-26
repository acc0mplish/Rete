//! Persistent single-use grant consumption ledger.
//!
//! PRD-1 section 6: grant consumption is recorded in local audit storage so
//! single use survives restarts; cancellation wins when it arrives before
//! consumption. The remote approval channel owns approval verification and
//! consults this ledger for the consumption verdict ([`crate::grant`] is the
//! single owner of the record).
//!
//! The ledger lives beside `audit.log` as `grants.log`, shares `audit.lock`,
//! uses u32 big-endian framing plus canonical CBOR, and fsyncs every append.
//! Record layouts:
//!
//! * consumed: `[0, request_id bstr 16, org_id bstr 16, session_nonce bstr 16,
//!   module String, params_hash bstr 32, peer_key_hash bstr 32, expires_at u64,
//!   consumed_at u64]`
//! * cancelled: `[1, request_id bstr 16, cancelled_at u64]`
//!
//! The earlier 7-element consumed layout is decoded for compatibility with zero
//! organization and session fields. Such a record is never treated as a fresh
//! consumption and cannot be reused by a request with a real organization and
//! session binding.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::cbor::{Encoder, decode_canonical};
use crate::error::{AuditError, CborError};
use crate::lock::{AuditLock, DEFAULT_LOCK_TIMEOUT};
use crate::paths::{
    create_private_file, enforce_directory_permissions, enforce_file_permissions, grant_ledger_path,
};

const RECORD_CONSUMED: u64 = 0;
const RECORD_CANCELLED: u64 = 1;
static GRANT_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Ledger configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GrantLedgerConfig {
    /// Lock acquisition wait timeout.
    pub lock_timeout: Duration,
}

impl Default for GrantLedgerConfig {
    fn default() -> Self {
        Self {
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
        }
    }
}

/// Approval binding presented when consuming a grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantConsumption {
    /// Request identifier of the approved grant.
    pub request_id: [u8; 16],
    /// Organization identifier bound to the grant.
    pub org_id: [u8; 16],
    /// Session nonce bound to the grant.
    pub session_nonce: [u8; 16],
    /// Module the grant applies to.
    pub module: String,
    /// Parameter-map hash bound to the grant.
    pub params_hash: [u8; 32],
    /// Peer key hash bound to the grant.
    pub peer_key_hash: [u8; 32],
    /// Approval expiry instant (Unix seconds).
    pub expires_at: u64,
}

/// Verdict of a grant consumption attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantVerdict {
    /// This call consumed the grant; the module may start.
    Consumed {
        /// Consumption timestamp.
        consumed_at: u64,
    },
    /// The grant had already been consumed with the same binding.
    AlreadyConsumed {
        /// Original consumption timestamp.
        consumed_at: u64,
    },
    /// A cancellation arrived before consumption and wins.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
    /// The request identifier exists but with a different organization,
    /// session, module, parameters, peer or expiry binding.
    BindingMismatch,
    /// The approval expiry instant has been reached; no consumption occurred.
    Expired {
        /// Approval expiry instant.
        expires_at: u64,
    },
}

/// Verdict of recording an approval cancellation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CancelVerdict {
    /// Cancellation was recorded before consumption.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
    /// Cancellation had already been recorded.
    AlreadyCancelled {
        /// Original cancellation timestamp.
        cancelled_at: u64,
    },
    /// The grant was already consumed, so cancellation does not override it.
    AlreadyConsumed {
        /// Consumption timestamp.
        consumed_at: u64,
    },
}

/// Stored ledger state for one request identifier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantStatus {
    /// The grant was consumed with this binding.
    Consumed {
        /// Stored organization binding.
        org_id: [u8; 16],
        /// Stored session nonce binding.
        session_nonce: [u8; 16],
        /// Stored module binding.
        module: String,
        /// Stored parameter hash.
        params_hash: [u8; 32],
        /// Stored peer key hash.
        peer_key_hash: [u8; 32],
        /// Stored approval expiry.
        expires_at: u64,
        /// Consumption timestamp.
        consumed_at: u64,
    },
    /// Cancellation won before consumption.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
}

/// File-backed grant consumption ledger sharing `audit.lock`.
#[derive(Clone, Debug)]
pub struct GrantLedger {
    path: PathBuf,
    audit_path: PathBuf,
    config: GrantLedgerConfig,
}

impl GrantLedger {
    /// Opens the ledger beside the audit log at `audit_log_path`.
    pub fn open(audit_log_path: impl Into<PathBuf>) -> Result<Self, AuditError> {
        Self::open_with_config(audit_log_path, GrantLedgerConfig::default())
    }

    /// Opens the ledger with an explicit lock timeout.
    pub fn open_with_config(
        audit_log_path: impl Into<PathBuf>,
        config: GrantLedgerConfig,
    ) -> Result<Self, AuditError> {
        let audit_path = audit_log_path.into();
        let directory = audit_path
            .parent()
            .ok_or_else(|| AuditError::Path("audit log path has no parent directory".to_owned()))?;
        fs::create_dir_all(directory)?;
        enforce_directory_permissions(directory)?;
        let path = grant_ledger_path(&audit_path);
        if !path.exists() {
            create_private_file(&path)?;
        }
        enforce_file_permissions(&path)?;
        Ok(Self {
            path,
            audit_path,
            config,
        })
    }

    /// Returns the ledger file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Consumes a grant exactly once.
    pub fn consume(
        &self,
        request: &GrantConsumption,
        now: u64,
    ) -> Result<GrantVerdict, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.audit_path, self.config.lock_timeout)?;
        let entries = self.load_under_lock()?;
        if let Some(entry) = entries.get(&request.request_id) {
            return Ok(match entry {
                LedgerEntry::Consumed(consumed) => {
                    if consumed.binding.matches(request) {
                        GrantVerdict::AlreadyConsumed {
                            consumed_at: consumed.consumed_at,
                        }
                    } else {
                        GrantVerdict::BindingMismatch
                    }
                }
                LedgerEntry::Cancelled { cancelled_at } => GrantVerdict::Cancelled {
                    cancelled_at: *cancelled_at,
                },
            });
        }
        if now >= request.expires_at {
            return Ok(GrantVerdict::Expired {
                expires_at: request.expires_at,
            });
        }
        let frame = encode_consumed_frame(request, now)?;
        append_durable(&self.path, &frame)?;
        Ok(GrantVerdict::Consumed { consumed_at: now })
    }

    /// Records a cancellation; cancellation wins only if it arrives before
    /// consumption.
    pub fn cancel(&self, request_id: [u8; 16], now: u64) -> Result<CancelVerdict, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.audit_path, self.config.lock_timeout)?;
        let entries = self.load_under_lock()?;
        if let Some(entry) = entries.get(&request_id) {
            return Ok(match entry {
                LedgerEntry::Cancelled { cancelled_at } => CancelVerdict::AlreadyCancelled {
                    cancelled_at: *cancelled_at,
                },
                LedgerEntry::Consumed(consumed) => CancelVerdict::AlreadyConsumed {
                    consumed_at: consumed.consumed_at,
                },
            });
        }
        let frame = encode_cancelled_frame(request_id, now)?;
        append_durable(&self.path, &frame)?;
        Ok(CancelVerdict::Cancelled { cancelled_at: now })
    }

    /// Returns the stored ledger status for a request identifier.
    pub fn status(&self, request_id: &[u8; 16]) -> Result<Option<GrantStatus>, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.audit_path, self.config.lock_timeout)?;
        let entries = self.load_under_lock()?;
        Ok(entries.get(request_id).map(|entry| match entry {
            LedgerEntry::Consumed(consumed) => GrantStatus::Consumed {
                org_id: consumed.binding.org_id,
                session_nonce: consumed.binding.session_nonce,
                module: consumed.binding.module.clone(),
                params_hash: consumed.binding.params_hash,
                peer_key_hash: consumed.binding.peer_key_hash,
                expires_at: consumed.binding.expires_at,
                consumed_at: consumed.consumed_at,
            },
            LedgerEntry::Cancelled { cancelled_at } => GrantStatus::Cancelled {
                cancelled_at: *cancelled_at,
            },
        }))
    }

    fn load_under_lock(
        &self,
    ) -> Result<std::collections::BTreeMap<[u8; 16], LedgerEntry>, AuditError> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(AuditError::Io(error)),
        };
        let parsed = parse_ledger_bytes(&bytes)?;
        if let Some(offset) = parsed.truncated_tail_start {
            rewrite_durable(&self.path, &bytes[..offset])?;
        }
        Ok(parsed.entries)
    }
}

struct ParsedLedger {
    entries: std::collections::BTreeMap<[u8; 16], LedgerEntry>,
    truncated_tail_start: Option<usize>,
}

fn parse_ledger_bytes(bytes: &[u8]) -> Result<ParsedLedger, AuditError> {
    let mut entries = std::collections::BTreeMap::new();
    let mut offset = 0usize;
    let mut truncated_tail_start = None;
    while offset < bytes.len() {
        if bytes.len() - offset < 4 {
            truncated_tail_start = Some(offset);
            break;
        }
        let len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let body_start = offset + 4;
        let Some(body_end) = body_start.checked_add(len) else {
            truncated_tail_start = Some(offset);
            break;
        };
        if body_end > bytes.len() {
            truncated_tail_start = Some(offset);
            break;
        }
        let body = &bytes[body_start..body_end];
        let entry = decode_ledger_entry(body)
            .map_err(|error| AuditError::GrantCorrupt(format!("record at {offset}: {error}")))?;
        match entry {
            DecodedEntry::Consumed(binding, consumed_at) => {
                if entries
                    .insert(
                        binding.request_id,
                        LedgerEntry::Consumed(ConsumedEntry {
                            binding,
                            consumed_at,
                        }),
                    )
                    .is_some()
                {
                    return Err(AuditError::GrantCorrupt(format!(
                        "conflicting record for request at offset {offset}"
                    )));
                }
            }
            DecodedEntry::Cancelled(request_id, cancelled_at) => {
                if entries
                    .insert(request_id, LedgerEntry::Cancelled { cancelled_at })
                    .is_some()
                {
                    return Err(AuditError::GrantCorrupt(format!(
                        "conflicting record for request at offset {offset}"
                    )));
                }
            }
        }
        offset = body_end;
    }
    Ok(ParsedLedger {
        entries,
        truncated_tail_start,
    })
}

/// Parses and validates grant ledger bytes with the same rules as
/// [`GrantLedger`], without modifying storage.
///
/// An incomplete trailing frame is accepted as recoverable, matching the
/// truncation [`GrantLedger`] performs on its next load. Malformed complete
/// records and duplicate or conflicting request identifiers are rejected with
/// [`AuditError::GrantCorrupt`].
pub(crate) fn validate_ledger_bytes(bytes: &[u8]) -> Result<(), AuditError> {
    parse_ledger_bytes(bytes).map(|_| ())
}

#[derive(Clone, Debug)]
struct ConsumedEntry {
    binding: GrantConsumption,
    consumed_at: u64,
}

#[derive(Clone, Debug)]
enum LedgerEntry {
    Consumed(ConsumedEntry),
    Cancelled { cancelled_at: u64 },
}

impl GrantConsumption {
    /// Returns whether `self` and `other` bind the same request parameters.
    pub fn matches(&self, other: &GrantConsumption) -> bool {
        self.request_id == other.request_id
            && self.org_id == other.org_id
            && self.session_nonce == other.session_nonce
            && self.module == other.module
            && self.params_hash == other.params_hash
            && self.peer_key_hash == other.peer_key_hash
            && self.expires_at == other.expires_at
    }
}

enum DecodedEntry {
    Consumed(GrantConsumption, u64),
    Cancelled([u8; 16], u64),
}

fn encode_consumed_frame(
    request: &GrantConsumption,
    consumed_at: u64,
) -> Result<Vec<u8>, AuditError> {
    let mut encoder = Encoder::new();
    encoder.array(9);
    encoder.uint(RECORD_CONSUMED);
    encoder.bytes(&request.request_id);
    encoder.bytes(&request.org_id);
    encoder.bytes(&request.session_nonce);
    encoder.text(&request.module);
    encoder.bytes(&request.params_hash);
    encoder.bytes(&request.peer_key_hash);
    encoder.uint(request.expires_at);
    encoder.uint(consumed_at);
    Ok(frame(encoder.into_bytes()))
}

fn encode_cancelled_frame(request_id: [u8; 16], cancelled_at: u64) -> Result<Vec<u8>, AuditError> {
    let mut encoder = Encoder::new();
    encoder.array(3);
    encoder.uint(RECORD_CANCELLED);
    encoder.bytes(&request_id);
    encoder.uint(cancelled_at);
    Ok(frame(encoder.into_bytes()))
}

fn frame(cbor: Vec<u8>) -> Vec<u8> {
    let len = cbor.len() as u32;
    let mut out = Vec::with_capacity(4 + cbor.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&cbor);
    out
}

fn decode_ledger_entry(body: &[u8]) -> Result<DecodedEntry, CborError> {
    let value = decode_canonical(body)?;
    let items = value
        .as_array()
        .ok_or_else(|| CborError::Unsupported("grant ledger record must be an array".to_owned()))?;
    let kind = items
        .first()
        .and_then(|value| value.as_u64())
        .ok_or_else(|| CborError::Unsupported("grant ledger kind must be an integer".to_owned()))?;
    match kind {
        RECORD_CONSUMED => {
            let (org_id, session_nonce, module_index) = match items.len() {
                7 => ([0u8; 16], [0u8; 16], 2usize),
                9 => (
                    fixed::<16>(&items[2], "org id")?,
                    fixed::<16>(&items[3], "session nonce")?,
                    4usize,
                ),
                other => {
                    return Err(CborError::Unsupported(format!(
                        "consumed grant record must have 7 or 9 elements, found {other}"
                    )));
                }
            };
            let request_id = fixed::<16>(&items[1], "request id")?;
            let module = items[module_index]
                .as_text()
                .ok_or_else(|| CborError::Unsupported("grant module must be text".to_owned()))?
                .to_owned();
            let params_hash = fixed::<32>(&items[module_index + 1], "params hash")?;
            let peer_key_hash = fixed::<32>(&items[module_index + 2], "peer key hash")?;
            let expires_at = items[module_index + 3]
                .as_u64()
                .ok_or_else(|| CborError::Unsupported("grant expiry must be u64".to_owned()))?;
            let consumed_at = items[module_index + 4]
                .as_u64()
                .ok_or_else(|| CborError::Unsupported("consumed_at must be u64".to_owned()))?;
            Ok(DecodedEntry::Consumed(
                GrantConsumption {
                    request_id,
                    org_id,
                    session_nonce,
                    module,
                    params_hash,
                    peer_key_hash,
                    expires_at,
                },
                consumed_at,
            ))
        }
        RECORD_CANCELLED => {
            if items.len() != 3 {
                return Err(CborError::Unsupported(
                    "cancelled grant record must have 3 elements".to_owned(),
                ));
            }
            let request_id = fixed::<16>(&items[1], "request id")?;
            let cancelled_at = items[2]
                .as_u64()
                .ok_or_else(|| CborError::Unsupported("cancelled_at must be u64".to_owned()))?;
            Ok(DecodedEntry::Cancelled(request_id, cancelled_at))
        }
        other => Err(CborError::Unsupported(format!(
            "unknown grant ledger record kind {other}"
        ))),
    }
}

fn fixed<const N: usize>(value: &crate::cbor::Value, field: &str) -> Result<[u8; N], CborError> {
    let bytes = value
        .as_bytes()
        .ok_or_else(|| CborError::Unsupported(format!("{field} must be a byte string")))?;
    if bytes.len() != N {
        return Err(CborError::Unsupported(format!(
            "{field} must be {N} bytes, found {}",
            bytes.len()
        )));
    }
    let mut out = [0u8; N];
    out.copy_from_slice(bytes);
    Ok(out)
}

fn append_durable(path: &Path, bytes: &[u8]) -> Result<(), AuditError> {
    let mut file = OpenOptions::new().append(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn rewrite_durable(path: &Path, bytes: &[u8]) -> Result<(), AuditError> {
    let parent = path
        .parent()
        .ok_or_else(|| AuditError::Path("grant ledger path has no parent".to_owned()))?;
    let temp = parent.join(format!(
        ".grants.log.tmp.{}.{}.{}",
        std::process::id(),
        crate::lock::now_unix_secs(),
        GRANT_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> Result<(), AuditError> {
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        enforce_file_permissions(&temp)?;
        fs::rename(&temp, path)?;
        #[cfg(unix)]
        {
            let directory = File::open(parent)?;
            directory.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
