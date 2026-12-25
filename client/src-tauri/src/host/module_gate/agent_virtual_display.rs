//! Minimal virtual-display surface for the `profile-agent` build.
//!
//! `host/virtual_display/` is owned by `display.topology` / `display.virtual`
//! / `display.privacy` (outside the agent seed). The host start path and the
//! config defaults still query the capability flags; they report unavailable.

#![allow(dead_code)]

/// Virtual display host support is not compiled in the agent profile.
pub fn available() -> bool {
    false
}

/// Startup recovery hook (no-op).
pub fn recover() {}

/// Exit cleanup hook (no-op).
pub fn shutdown() {}

/// Windows virtual display GPU preference.
#[cfg(windows)]
pub mod gpu {
    pub fn preference() -> String {
        String::new()
    }

    pub fn set(_hub: &crate::status::StatusHub, _gpu: String) {}

    pub fn names() -> anyhow::Result<Vec<String>> {
        Ok(Vec::new())
    }
}

/// Windows privacy-saver probe.
#[cfg(windows)]
pub mod saver {
    pub fn supported() -> bool {
        false
    }
}

/// Current privacy settings snapshot.
#[cfg(any(windows, target_os = "macos"))]
pub mod settings {
    use crate::status::{PrivacySettings, StatusHub};

    pub(crate) fn current() -> PrivacySettings {
        PrivacySettings::default()
    }

    pub(crate) fn set(_hub: &StatusHub, _change: Change) {}

    #[derive(Clone, serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(crate) enum Change {
        Policy(crate::config::PrivacyPolicy),
        #[cfg(windows)]
        Saver(bool),
        #[cfg(windows)]
        SaverUsb(bool),
        #[cfg(windows)]
        Image(Option<String>),
    }
}
