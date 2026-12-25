//! Minimal `crate::devices` stand-in for the `profile-agent` build.
//!
//! `devices.rs` belongs to `devices.address-book` (Local only), which the agent
//! seed excludes. Config serialization still references the device value type;
//! this stand-in parses/renders no devices.

#![allow(dead_code)]

use anyhow::Result;
use serde::{Deserialize, Serialize};
use toml_edit::{Datetime, DocumentMut, Table};

/// Maximum number of entries kept in the config file.
pub const MAX_IN_FILE: usize = 200;

/// One saved controller device.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    #[serde(default)]
    pub server: String,
    pub code: String,
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub os: String,
}

/// Local view style (unused in the agent profile).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum ViewStyle {
    LocalFit,
    Native { percent: u16 },
}

/// Load saved devices (none in the agent profile).
pub fn load() -> Vec<Device> {
    Vec::new()
}

/// Parse devices from a config document (none in the agent profile).
pub fn entries(_doc: &DocumentMut) -> Vec<Device> {
    Vec::new()
}

/// Normalize/seal devices for writing (pass-through empty list).
pub fn for_file(_mine: Vec<Device>) -> Result<Vec<Device>> {
    Ok(Vec::new())
}

/// Render one device table (none in the agent profile).
pub fn to_table(_d: &Device) -> Option<Table> {
    None
}

/// Convert a TOML datetime to Unix milliseconds (unused in the agent profile).
pub(crate) fn to_millis(_d: &Datetime) -> Option<i64> {
    None
}

/// Convert Unix milliseconds to a TOML datetime (unused in the agent profile).
pub(crate) fn from_millis(_ms: i64) -> Option<Datetime> {
    None
}
