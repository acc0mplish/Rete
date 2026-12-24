//! Compile-time stand-in for the terminal host module in `test-no-terminal`
//! builds. The terminal pilot is excluded as a whole; only the status shape
//! used by the host UI remains so callers keep a stable status contract.

/// Local terminal summary kept as an empty status shape.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "client", derive(serde::Serialize, serde::Deserialize))]
pub struct LocalTerm {
    /// Terminal number shown in the host UI.
    pub number: u32,
    /// Terminal title.
    pub name: String,
    /// Whether a controller is attached.
    pub attached: bool,
}
