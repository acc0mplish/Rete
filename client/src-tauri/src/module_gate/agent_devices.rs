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

/// Convert a TOML datetime to Unix milliseconds.
pub(crate) fn to_millis(d: &Datetime) -> Option<i64> {
    let date = d.date?;
    let (y, m, day) = (
        i64::from(date.year),
        i64::from(date.month),
        i64::from(date.day),
    );
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let (h, min, s) = d.time.map_or((0, 0, 0), |t| {
        (
            i64::from(t.hour),
            i64::from(t.minute),
            i64::from(t.second.unwrap_or(0)),
        )
    });
    let offset_min = match d.offset {
        Some(toml_edit::Offset::Custom { minutes }) => i64::from(minutes),
        _ => 0,
    };
    Some(((days * 24 + h) * 60 + min - offset_min) * 60_000 + s * 1000)
}

/// Convert Unix milliseconds to a TOML datetime.
pub(crate) fn from_millis(ms: i64) -> Option<Datetime> {
    if ms <= 0 {
        return None;
    }
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    Some(Datetime {
        date: Some(toml_edit::Date {
            year: u16::try_from(year).ok()?,
            month: month as u8,
            day: day as u8,
        }),
        time: Some(toml_edit::Time {
            hour: (rem / 3600) as u8,
            minute: (rem / 60 % 60) as u8,
            second: Some((rem % 60) as u8),
            nanosecond: None,
        }),
        offset: Some(toml_edit::Offset::Z),
    })
}
