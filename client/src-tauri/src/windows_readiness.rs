use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

type Readiness = (&'static str, &'static str);

const FLAG: &str = "--print-windows-readiness";
const MAX_GENERATION: u64 = 9_007_199_254_740_991;

pub fn sampled_at() -> io::Result<u64> {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    u64::try_from(elapsed.as_millis()).map_err(io::Error::other)
}

pub fn dispatch(
    args: impl Iterator<Item = OsString>,
    probe: impl FnOnce() -> Option<Readiness>,
    clock: impl FnOnce() -> io::Result<u64>,
    output: impl Write,
    run_standard: impl FnOnce() -> ExitCode,
) -> ExitCode {
    match print_if_requested(args, probe, clock, output) {
        Ok(false) => run_standard(),
        Ok(true) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

fn parse_request(mut args: impl Iterator<Item = OsString>) -> io::Result<Option<(String, u64)>> {
    let invalid = io::ErrorKind::InvalidInput;
    let Some(flag) = args.next() else {
        return Ok(None);
    };
    if flag != FLAG {
        if flag
            .as_encoded_bytes()
            .strip_prefix(FLAG.as_bytes())
            .is_some_and(|suffix| suffix.starts_with(b"="))
        {
            return Err(invalid.into());
        }
        return Ok(None);
    }

    let (Some(id), Some(generation), None) = (args.next(), args.next(), args.next()) else {
        return Err(invalid.into());
    };
    let id = id.into_string().map_err(|_| invalid)?;
    if !(1..=64).contains(&id.len())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(invalid.into());
    }
    let generation = generation.to_str().ok_or(invalid)?;
    if !matches!(generation.as_bytes().first(), Some(b'1'..=b'9'))
        || !generation.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid.into());
    }
    let generation = generation.parse::<u64>().map_err(|_| invalid)?;
    if generation > MAX_GENERATION {
        return Err(invalid.into());
    }
    Ok(Some((id, generation)))
}

fn print_if_requested(
    args: impl Iterator<Item = OsString>,
    probe: impl FnOnce() -> Option<Readiness>,
    clock: impl FnOnce() -> io::Result<u64>,
    mut output: impl Write,
) -> io::Result<bool> {
    let Some((id, generation)) = parse_request(args)? else {
        return Ok(false);
    };
    // Time spent waiting for SCM counts toward the age of the observation.
    let sampled_at = clock()?;
    let (install, service) = probe().ok_or(io::ErrorKind::Unsupported)?;
    if !matches!(
        (install, service),
        ("system", "running" | "stopped" | "unknown")
            | ("user", "not-applicable")
            | ("unknown", "unknown")
    ) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let value = serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "generation": generation,
        "os": "windows",
        "profile": "full",
        "version": env!("CARGO_PKG_VERSION"),
        "sampledAt": sampled_at,
        "checks": {
            "install": install,
            "service": service,
            "tray": "unknown",
            "session": "unknown",
        },
    });
    let mut line = serde_json::to_vec(&value)?;
    line.push(b'\n');
    output.write_all(&line)?;
    output.flush()?;
    Ok(true)
}

#[cfg(test)]
mod tests;
