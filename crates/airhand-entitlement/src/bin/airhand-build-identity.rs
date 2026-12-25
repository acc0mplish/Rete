//! Build-time validator/emitter for the base desktop build identity.
//!
//! Usage:
//!   airhand-build-identity --config <path> [--tauri-out <path>]
//!
//! The config is validated through the same strict loader used by
//! `client/src-tauri/build.rs` (`airhand_entitlement::load_build_identity_config`).
//! The emitted Tauri override drives the base product name and bundle identifier.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use airhand_entitlement::{base_tauri_config_override, load_build_identity_config};

const USAGE: &str = "\
usage:
  airhand-build-identity --config <path> [--tauri-out <path>]";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            eprintln!("{USAGE}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args
        .first()
        .is_some_and(|arg| matches!(arg.as_str(), "help" | "--help" | "-h"))
    {
        println!("{USAGE}");
        return Ok(());
    }
    let flags = parse_flags(&args)?;
    for name in flags.keys() {
        if !matches!(name.as_str(), "config" | "tauri-out") {
            return Err(format!("unknown flag --{name}"));
        }
    }
    let config_path = flags
        .get("config")
        .and_then(|values| values.first())
        .ok_or_else(|| "missing --config".to_owned())?;
    let tauri_out = flags
        .get("tauri-out")
        .and_then(|values| values.first())
        .map(PathBuf::from);
    let config = load_build_identity_config(&PathBuf::from(config_path))
        .map_err(|error| error.to_string())?;
    let override_json = base_tauri_config_override(&config).map_err(|error| error.to_string())?;
    let mut text =
        serde_json::to_string_pretty(&override_json).map_err(|error| error.to_string())?;
    text.push('\n');
    match tauri_out {
        Some(path) => {
            write_parent(&path, text.as_bytes()).map_err(|error| error.to_string())?;
            println!("identity {} ({})", config.product_name, config.bundle_id);
        }
        None => print!("{text}"),
    }
    Ok(())
}

fn write_parent(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes)
}

fn parse_flags(args: &[String]) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut values: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut index = 0;
    while index < args.len() {
        let flag = &args[index];
        let Some(name) = flag.strip_prefix("--") else {
            return Err(format!("unexpected argument {flag}"));
        };
        if name.is_empty() {
            return Err("empty flag name".to_owned());
        }
        let value = args
            .get(index + 1)
            .ok_or_else(|| format!("missing value for --{name}"))?;
        if value.starts_with("--") {
            return Err(format!("missing value for --{name}"));
        }
        values
            .entry(name.to_owned())
            .or_default()
            .push(value.clone());
        index += 2;
    }
    Ok(values)
}
