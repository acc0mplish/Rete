use std::ffi::OsString;
use std::io::{self, Write};

mod stream;
pub use stream::watch_if_requested;

const MAX_GENERATION: u64 = 9_007_199_254_740_991;

pub fn print_if_requested(
    args: impl Iterator<Item = OsString>,
    probe: impl FnOnce() -> Option<(bool, bool)>,
    output: impl Write,
) -> io::Result<bool> {
    let Some((id, generation)) = parse_request(args, "--print-feature-status")? else {
        return Ok(false);
    };
    write_snapshot(
        output,
        &id,
        generation,
        std::env::consts::OS,
        profile(),
        probe,
    )?;
    Ok(true)
}

fn parse_request(
    mut args: impl Iterator<Item = OsString>,
    expected_flag: &str,
) -> io::Result<Option<(String, u64)>> {
    let Some(flag) = args.next() else {
        return Ok(None);
    };
    if flag != expected_flag {
        if flag
            .as_encoded_bytes()
            .strip_prefix(expected_flag.as_bytes())
            .is_some_and(|suffix| suffix.starts_with(b"="))
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        return Ok(None);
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
    Ok(Some((id.to_owned(), generation)))
}

fn profile() -> &'static str {
    rete_entitlement::resolve_base_profile_from_features(
        cfg!(feature = "profile-controller"),
        cfg!(feature = "profile-agent"),
    )
}

fn validate_binding(id: &str, generation: u64) -> io::Result<()> {
    if !(1..=64).contains(&id.len())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || !(1..=MAX_GENERATION).contains(&generation)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(())
}

fn snapshot(
    id: &str,
    generation: u64,
    os: &str,
    profile: &str,
    probe: impl FnOnce() -> Option<(bool, bool)>,
) -> io::Result<serde_json::Value> {
    let status = match (os, profile) {
        ("macos", "full") => match probe() {
            Some((true, true)) => "available",
            Some(_) => "permission-required",
            None => return Err(io::ErrorKind::Unsupported.into()),
        },
        ("macos", "controller") => "not-applicable",
        _ => return Err(io::ErrorKind::Unsupported.into()),
    };

    Ok(serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "generation": generation,
        "os": os,
        "version": env!("CARGO_PKG_VERSION"),
        "features": {
            "profile": profile,
            "modules": { "core.host": status },
        },
    }))
}

fn write_snapshot(
    output: impl Write,
    id: &str,
    generation: u64,
    os: &str,
    profile: &str,
    probe: impl FnOnce() -> Option<(bool, bool)>,
) -> io::Result<()> {
    validate_binding(id, generation)?;
    write_line(output, &snapshot(id, generation, os, profile, probe)?)
}

fn write_line(mut output: impl Write, value: &serde_json::Value) -> io::Result<()> {
    serde_json::to_writer(&mut output, value)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests;
