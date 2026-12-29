//! In-memory preview for a single synthetic serial instrument path per transport.

mod transport;
pub use transport::{AUDIT_CAPACITY, AuditEvent, SerialPreview};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceKind {
    SyntheticSerialInstrument,
    SecurityKey,
    Dongle,
    Storage,
    Hid,
    Composite,
    Isochronous,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rejection {
    UnsupportedDevice(DeviceKind),
    PolicyDenied,
    FeatureDisabled,
    RuntimeDisabled,
    FreeTierRequired,
    UnsupportedPeer,
    AuditUnavailable,
    WrongScope,
    NotApproved,
    AlreadyAttached,
    AlreadyApproved,
    Disconnected,
    StaleGeneration,
    Revoked,
    InvalidMeasurement,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Gates {
    pub policy_allows: bool,
    pub feature_enabled: bool,
    pub runtime_enabled: bool,
    pub free_tier: bool,
    pub controller_supported: bool,
    pub host_supported: bool,
    pub audit_available: bool,
}

impl Gates {
    fn check(self) -> Result<(), Rejection> {
        [
            (self.policy_allows, Rejection::PolicyDenied),
            (self.feature_enabled, Rejection::FeatureDisabled),
            (self.runtime_enabled, Rejection::RuntimeDisabled),
            (self.free_tier, Rejection::FreeTierRequired),
            (
                self.controller_supported && self.host_supported,
                Rejection::UnsupportedPeer,
            ),
            (self.audit_available, Rejection::AuditUnavailable),
        ]
        .into_iter()
        .find_map(|(allowed, reason)| (!allowed).then_some(reason))
        .map_or(Ok(()), Err)
    }
}

/// Synthetic identifiers only. A path identifies one instrument within the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    pub session: u64,
    pub path: u64,
}

/// Opaque attachment identity. Tokens from another transport cannot match.
#[derive(Clone, Debug)]
pub struct Generation(std::sync::Arc<()>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unit {
    Volt,
    Ampere,
    Celsius,
}

pub const MAX_ABS_MILLIUNITS: u32 = 1_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Measurement {
    pub milliunits: i32,
    pub unit: Unit,
}

#[cfg(test)]
mod tests;
