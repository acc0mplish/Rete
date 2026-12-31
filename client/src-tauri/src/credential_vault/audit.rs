use std::fmt;

use serde::ser::{SerializeStruct, Serializer};
use serde::Serialize;

use super::reference::{ConsumerId, Provider, VaultReference};

/// Fixed placeholder emitted wherever consumer or reference identifiers are
/// exposed outside the vault boundary.
const REDACTED: &str = "redacted";

/// Secret-free outcome recorded for one vault request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum VaultAuditOutcome {
    /// A fresh ephemeral credential was issued at `generation`.
    Granted { generation: u64 },
    /// The request was refused with a stable reason code.
    Refused { reason: &'static str },
}

/// Secret-free audit record for one vault request.
///
/// The typed provider, reference, consumer, rotation generation and closed
/// refusal code are retained internally. No credential bytes are stored, and
/// consumer/reference identifiers are redacted from log lines, serialized
/// output and `Debug` renderings.
#[derive(Clone, PartialEq, Eq)]
pub struct VaultAuditRecord {
    pub provider: Provider,
    pub reference: VaultReference,
    pub consumer: ConsumerId,
    pub outcome: VaultAuditOutcome,
}

impl VaultAuditRecord {
    /// Renders the audit metadata for a log line without credential bytes or
    /// consumer/reference identifiers.
    pub fn log_line(&self) -> String {
        match self.outcome {
            VaultAuditOutcome::Granted { generation } => format!(
                "credential_vault provider={} reference={REDACTED} consumer={REDACTED} granted generation={generation}",
                self.provider.as_str(),
            ),
            VaultAuditOutcome::Refused { reason } => format!(
                "credential_vault provider={} reference={REDACTED} consumer={REDACTED} refused reason={reason}",
                self.provider.as_str(),
            ),
        }
    }
}

impl fmt::Debug for VaultAuditRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultAuditRecord")
            .field("provider", &self.provider)
            .field("reference", &REDACTED)
            .field("consumer", &REDACTED)
            .field("outcome", &self.outcome)
            .finish()
    }
}

impl Serialize for VaultAuditRecord {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("VaultAuditRecord", 4)?;
        state.serialize_field("provider", &self.provider)?;
        state.serialize_field("reference", REDACTED)?;
        state.serialize_field("consumer", REDACTED)?;
        state.serialize_field("outcome", &self.outcome)?;
        state.end()
    }
}
