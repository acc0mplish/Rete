use std::ffi::OsString;
use std::io::{self, Write};

const FLAG: &str = "--print-feature-status";
const MAX_GENERATION: u64 = 9_007_199_254_740_991;

pub fn print_if_requested(
    mut args: impl Iterator<Item = OsString>,
    probe: impl FnOnce() -> Option<(bool, bool)>,
    output: impl Write,
) -> io::Result<bool> {
    let Some(flag) = args.next() else {
        return Ok(false);
    };
    if flag != FLAG {
        if flag
            .as_encoded_bytes()
            .starts_with(b"--print-feature-status=")
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        return Ok(false);
    }

    let (Some(id), Some(generation), None) = (args.next(), args.next(), args.next()) else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    let id = id.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    let generation = generation.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    if !matches!(generation.as_bytes().first(), Some(b'1'..=b'9'))
        || !generation.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let generation = generation
        .parse::<u64>()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let profile = rete_entitlement::resolve_base_profile_from_features(
        cfg!(feature = "profile-controller"),
        cfg!(feature = "profile-agent"),
    );
    write_snapshot(output, id, generation, std::env::consts::OS, profile, probe)?;
    Ok(true)
}

fn write_snapshot(
    mut output: impl Write,
    id: &str,
    generation: u64,
    os: &str,
    profile: &str,
    probe: impl FnOnce() -> Option<(bool, bool)>,
) -> io::Result<()> {
    if !(1..=64).contains(&id.len())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || !(1..=MAX_GENERATION).contains(&generation)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }

    let status = match (os, profile) {
        ("macos", "full") => match probe() {
            Some((true, true)) => "available",
            Some(_) => "permission-required",
            None => return Err(io::ErrorKind::Unsupported.into()),
        },
        ("macos", "controller") => "not-applicable",
        _ => return Err(io::ErrorKind::Unsupported.into()),
    };

    let snapshot = serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "generation": generation,
        "os": os,
        "version": env!("CARGO_PKG_VERSION"),
        "features": {
            "profile": profile,
            "modules": { "core.host": status },
        },
    });
    serde_json::to_writer(&mut output, &snapshot)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests;
