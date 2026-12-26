//! Build-time emitter for one optional white-label build setting.
//!
//! Usage:
//!   rete-white-label-build --config <path> [--root <dir>]
//!       [--plan-out <path>] [--tauri-out <path>] [--assets-out <dir>]
//!
//! The config is validated through the same strict loader used by the M4
//! white-label core (`rete_entitlement::load_white_label_config`). The
//! emitted plan drives the frontend build; the Tauri override drives the
//! product name and bundle identifier.

use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use rete_entitlement::white_label_build::emit_build_setting;

const USAGE: &str = "\
usage:
  rete-white-label-build --config <path> [--root <dir>] \\
      [--plan-out <path>] [--tauri-out <path>] [--assets-out <dir>]";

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
        if !matches!(
            name.as_str(),
            "config" | "root" | "plan-out" | "tauri-out" | "assets-out"
        ) {
            return Err(format!("unknown flag --{name}"));
        }
    }
    let config = flags
        .get("config")
        .and_then(|values| values.first())
        .ok_or_else(|| "missing --config".to_owned())?;
    let root = flags
        .get("root")
        .and_then(|values| values.first())
        .map(PathBuf::from);
    let plan_out = flags
        .get("plan-out")
        .and_then(|values| values.first())
        .map(PathBuf::from);
    let tauri_out = flags
        .get("tauri-out")
        .and_then(|values| values.first())
        .map(PathBuf::from);
    let assets_out = flags
        .get("assets-out")
        .and_then(|values| values.first())
        .map(PathBuf::from);
    let any_output = plan_out.is_some() || tauri_out.is_some() || assets_out.is_some();
    let plan = emit_build_setting(
        &PathBuf::from(config),
        root.as_deref(),
        plan_out.as_deref(),
        tauri_out.as_deref(),
        assets_out.as_deref(),
    )
    .map_err(|error| error.to_string())?;
    if !any_output {
        let text = serde_json::to_string_pretty(&plan).map_err(|error| error.to_string())?;
        println!("{text}");
    } else {
        println!("brand {}", plan.brand_id);
        println!("profile {}", plan.profile);
        println!(
            "tauri productName={:?} identifier={:?}",
            plan.tauri_config.product_name, plan.tauri_config.identifier
        );
    }
    Ok(())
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
