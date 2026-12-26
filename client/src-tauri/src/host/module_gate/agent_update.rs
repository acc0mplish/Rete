//! Minimal `crate::update` stand-in for the `profile-agent` build.
//!
//! `update/` belongs to `system.update` (Local only), which the agent seed
//! excludes. The config parser and status hub still reference the channel and
//! status value types; updates are disabled in this build.

#![allow(dead_code)]

/// Release update channel.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Channel {
    #[default]
    Stable,
    Prerelease,
}

impl Channel {
    /// Stable channel code stored in config.
    pub fn code(self) -> &'static str {
        match self {
            Channel::Stable => "stable",
            Channel::Prerelease => "prerelease",
        }
    }

    /// Parse a channel code.
    pub fn from_code(code: &str) -> Option<Channel> {
        match code {
            "stable" => Some(Channel::Stable),
            "prerelease" => Some(Channel::Prerelease),
            _ => None,
        }
    }
}

/// Normalize an update proxy prefix (passthrough for valid-looking values).
pub fn normalize_proxy(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Update state (always idle in the agent profile).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpdateStatus;

/// Update target kind (unused in the agent profile).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Target {
    #[default]
    Portable,
}

impl Target {
    pub fn detect(_service_mode: bool, _user_install: bool) -> Self {
        Self::Portable
    }
}

/// Initial update status.
pub fn initial(_target: &Target) -> UpdateStatus {
    UpdateStatus
}

/// Open a URL in the browser (unused in the agent profile).
pub fn open_url(_url: &str) {}
