//! Prints the M0-17 profile seed inclusion set for one matrix cell.
//!
//! Usage:
//!   airhand-profile-seed <profile> <platforms_csv> <stage> [--exclude <feature>]
//!
//! Example:
//!   airhand-profile-seed controller Macos M1
//!   airhand-profile-seed full Windows M1 --exclude test-no-terminal
//!
//! The output is a single-line JSON object used by the inspection harness.

use std::process::ExitCode;

use airhand_module::manifest::Role;
use airhand_module::manifest::seeds::seed_manifests;
use airhand_module::profile::{BuildFeature, Profile, Stage, compute_seed, parse_platform};

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Host => "Host",
        Role::Controller => "Controller",
        Role::Relay => "Relay",
        Role::Agent => "Agent",
        Role::Local => "Local",
        Role::Server => "Server",
    }
}

fn usage() -> ExitCode {
    eprintln!(
        "usage: airhand-profile-seed <profile> <platforms_csv> <stage> [--exclude <feature>]"
    );
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 3 {
        return usage();
    }
    let profile = match Profile::parse(&args[0]) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("{error}");
            return usage();
        }
    };
    let mut platforms = Vec::new();
    for token in args[1].split(',').filter(|token| !token.is_empty()) {
        match parse_platform(token) {
            Ok(platform) => platforms.push(platform),
            Err(error) => {
                eprintln!("{error}");
                return usage();
            }
        }
    }
    if platforms.is_empty() {
        return usage();
    }
    let stage = match Stage::parse(&args[2]) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("{error}");
            return usage();
        }
    };
    let mut exclusion = None;
    let mut index = 3;
    while index < args.len() {
        match args[index].as_str() {
            "--exclude" => {
                index += 1;
                let Some(value) = args.get(index) else {
                    return usage();
                };
                match BuildFeature::parse(value) {
                    Ok(feature) => exclusion = Some(feature),
                    Err(error) => {
                        eprintln!("{error}");
                        return usage();
                    }
                }
            }
            _ => return usage(),
        }
        index += 1;
    }
    let manifests = seed_manifests();
    let units = match compute_seed(&manifests, profile, &platforms, stage, exclusion) {
        Ok(units) => units,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(1);
        }
    };
    let platform_tokens = platforms
        .iter()
        .map(|platform| format!("\"{}\"", platform.as_str()))
        .collect::<Vec<_>>()
        .join(",");
    let unit_tokens = units
        .iter()
        .map(|unit| format!("[\"{}\",\"{}\"]", unit.module, role_name(unit.role)))
        .collect::<Vec<_>>()
        .join(",");
    let exclusion_token = match exclusion {
        Some(feature) => format!("\"{}\"", feature.as_str()),
        None => "null".to_owned(),
    };
    println!(
        "{{\"profile\":\"{}\",\"platforms\":[{}],\"stage\":\"{}\",\"exclusion\":{},\"units\":[{}]}}",
        profile.as_str(),
        platform_tokens,
        stage.as_str(),
        exclusion_token,
        unit_tokens
    );
    ExitCode::SUCCESS
}
