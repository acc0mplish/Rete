//! Minimal `crate::sysinfo` stand-in for the `profile-agent` build.
//! `sysinfo.rs` is owned by `system.maintenance`, which the agent seed excludes.
//!
//! Only the host identity strings used by the config/link layer are needed.

#![allow(dead_code)]

/// Returns `(computer name, OS name)`.
pub fn host_identity() -> (String, String) {
    let name = ["COMPUTERNAME", "HOSTNAME"]
        .into_iter()
        .find_map(|key| std::env::var(key).ok().filter(|v| !v.trim().is_empty()))
        .unwrap_or_default();
    let os = match std::env::consts::OS {
        "macos" => "macOS".to_string(),
        "windows" => "Windows".to_string(),
        "linux" => "Linux".to_string(),
        other => other.to_string(),
    };
    (name, os)
}

/// Windows build number (only used on Windows).
#[cfg(windows)]
pub(crate) fn windows_build() -> u32 {
    0
}
