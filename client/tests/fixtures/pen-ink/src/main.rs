use std::ffi::{OsStr, OsString};
use std::fmt::Write as _;
use std::io::{self, Read};
use std::process::ExitCode;

#[cfg(windows)]
mod ink;
#[cfg(test)]
mod trace_tests;

const CONTACT_COUNT: usize = 64;
const SAMPLE_COUNT: usize = CONTACT_COUNT + 1;
const RECEIPT: &str = "RETE_INK_V1 contacts=64 released=1";

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
struct Sample {
    x: f32,
    y: f32,
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
    contact: bool,
}

fn validate_trace(input: impl Read) -> Result<[Sample; SAMPLE_COUNT], &'static str> {
    let mut expected = String::from("rete-pen-v1\n");
    let samples = std::array::from_fn(|index| {
        let contact = index < CONTACT_COUNT;
        let tilt_x = index.min(CONTACT_COUNT - 1) as i32 - 32;
        let tilt_y = -tilt_x;
        let pressure = if contact { index + 1 } else { 0 };
        let contact_value = u8::from(contact);
        writeln!(
            expected,
            "16 32 {pressure} {tilt_x} {tilt_y} {contact_value}"
        )
        .expect("writing to a String cannot fail");
        Sample {
            x: 16.0,
            y: 32.0,
            pressure: pressure as f32 / 64.0,
            tilt_x: tilt_x as f32,
            tilt_y: tilt_y as f32,
            contact,
        }
    });

    let limit = expected.len() + 1;
    let mut actual = Vec::with_capacity(limit);
    input
        .take(limit as u64)
        .read_to_end(&mut actual)
        .map_err(|_| "could not read synthetic trace")?;
    if actual.as_slice() != expected.as_bytes() {
        return Err("invalid synthetic trace");
    }
    Ok(samples)
}

#[cfg(windows)]
fn verify_host(samples: &[Sample]) -> Result<(), &'static str> {
    ink::verify(samples)
}

#[cfg(not(windows))]
fn verify_host(_samples: &[Sample]) -> Result<(), &'static str> {
    Err("Windows Ink unavailable on this host")
}

fn run(
    args: impl IntoIterator<Item = OsString>,
    input: impl Read,
) -> Result<&'static str, &'static str> {
    let mut args = args.into_iter();
    if args.next().as_deref() != Some(OsStr::new("--synthetic")) || args.next().is_some() {
        return Err("expected exactly --synthetic");
    }

    let samples = validate_trace(input)?;
    verify_host(&samples)?;
    Ok(RECEIPT)
}

fn main() -> ExitCode {
    match run(std::env::args_os().skip(1), io::stdin().lock()) {
        Ok(receipt) => {
            println!("{receipt}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
