use std::fmt;

use serde::Serialize;

/// Maximum length of an opaque vault reference or consumer identifier.
pub const MAX_IDENTIFIER_BYTES: usize = 96;

/// Supported external vault provider families.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    OnePassword,
    Bitwarden,
}

impl Provider {
    /// Stable lowercase provider token.
    pub const fn as_str(self) -> &'static str {
        match self {
            Provider::OnePassword => "one_password",
            Provider::Bitwarden => "bitwarden",
        }
    }
}

impl fmt::Display for Provider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Validation failure for a defensive opaque identifier.
///
/// No raw input is echoed, so malformed untrusted values cannot be reflected
/// through logs or errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentifierError {
    Empty,
    TooLong,
    InvalidStart,
    InvalidCharacter,
}

impl fmt::Display for IdentifierError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            IdentifierError::Empty => "opaque identifier is empty",
            IdentifierError::TooLong => "opaque identifier is too long",
            IdentifierError::InvalidStart => "opaque identifier must start with an ASCII letter or digit",
            IdentifierError::InvalidCharacter => {
                "opaque identifier contains an unsupported character"
            }
        })
    }
}

impl std::error::Error for IdentifierError {}

fn validate_identifier(value: &str) -> Result<(), IdentifierError> {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return Err(IdentifierError::Empty);
    }
    if bytes.len() > MAX_IDENTIFIER_BYTES {
        return Err(IdentifierError::TooLong);
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(IdentifierError::InvalidStart);
    }
    if !bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(IdentifierError::InvalidCharacter);
    }
    Ok(())
}

/// Defensive typed reference to one credential in a named provider.
///
/// The identifier is an opaque non-secret locator validated at construction;
/// it is not a secret and contains no whitespace, slash, control characters
/// or empty segments. The provider is part of the type so a reference cannot
/// be routed to the wrong provider family.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct VaultReference {
    provider: Provider,
    id: String,
}

impl VaultReference {
    /// Validates and constructs a typed reference.
    pub fn new(provider: Provider, id: impl AsRef<str>) -> Result<Self, IdentifierError> {
        let id = id.as_ref();
        validate_identifier(id)?;
        Ok(Self {
            provider,
            id: id.to_owned(),
        })
    }

    /// Provider family this reference belongs to.
    pub const fn provider(&self) -> Provider {
        self.provider
    }

    /// Validated opaque reference identifier.
    pub fn id(&self) -> &str {
        &self.id
    }
}

impl fmt::Display for VaultReference {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.provider.as_str(), self.id)
    }
}

/// Validated opaque consumer identifier.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct ConsumerId(String);

impl ConsumerId {
    /// Validates and constructs a consumer identifier.
    pub fn new(id: impl AsRef<str>) -> Result<Self, IdentifierError> {
        let id = id.as_ref();
        validate_identifier(id)?;
        Ok(Self(id.to_owned()))
    }

    /// Validated identifier text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Explicit credential consumer identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Consumer {
    id: ConsumerId,
}

impl Consumer {
    /// Creates a consumer with a validated opaque identifier.
    pub fn new(id: impl AsRef<str>) -> Result<Self, IdentifierError> {
        Ok(Self {
            id: ConsumerId::new(id)?,
        })
    }

    /// Consumer identifier used for grants and audit records.
    pub fn id(&self) -> &ConsumerId {
        &self.id
    }
}

/// Privilege bit set required before a provider is contacted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Privileges(u8);

impl Privileges {
    /// No privileges: explicitly not allowed to read.
    pub const NONE: Self = Self(0);
    /// Permission to request an ephemeral credential for a granted reference.
    pub const READ: Self = Self(0b0000_0001);

    /// Returns whether all bits in `required` are present.
    pub const fn contains(self, required: Self) -> bool {
        (self.0 & required.0) == required.0
    }
}
