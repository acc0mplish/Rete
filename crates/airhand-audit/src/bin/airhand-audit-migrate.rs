//! One-time audit storage migration CLI for host and operator use.
//!
//! Usage:
//!   airhand-audit-migrate --legacy <dir> --new <dir>
//!       [--mode copy|move] [--on-conflict fail|overwrite]
//!       [--allow-corrupt] [--lock-timeout-ms <ms>]
//!
//! Both directory arguments hold `audit.log`, optional `grants.log` and the
//! transient `audit.lock` sidecar. Default paths are not assumed; pass the
//! legacy and new directories explicitly.

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use airhand_audit::AuditError;
use airhand_audit::migrate::{
    ConflictPolicy, FileMigration, MigrationMode, MigrationOptions, MigrationStatus,
    migrate_audit_directories,
};

fn print_usage() {
    eprintln!(
        "usage: airhand-audit-migrate --legacy <dir> --new <dir> [--mode copy|move] \
         [--on-conflict fail|overwrite] [--allow-corrupt] [--lock-timeout-ms <ms>]"
    );
}

fn usage() -> ExitCode {
    print_usage();
    ExitCode::from(2)
}

fn next_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, ExitCode> {
    *index += 1;
    args.get(*index).cloned().ok_or_else(|| {
        eprintln!("missing value for {flag}");
        ExitCode::from(2)
    })
}

fn file_outcome(value: FileMigration) -> &'static str {
    match value {
        FileMigration::Absent => "absent",
        FileMigration::Copied => "copied",
        FileMigration::Moved => "moved",
        FileMigration::RemovedFromNew => "removed-from-new",
    }
}

fn status_name(value: MigrationStatus) -> &'static str {
    match value {
        MigrationStatus::NoLegacy => "no-legacy",
        MigrationStatus::LockCleared => "lock-cleared",
        MigrationStatus::Migrated => "migrated",
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut legacy: Option<PathBuf> = None;
    let mut new: Option<PathBuf> = None;
    let mut options = MigrationOptions::default();

    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--legacy" => match next_value(&args, &mut index, "--legacy") {
                Ok(value) => legacy = Some(PathBuf::from(value)),
                Err(code) => return code,
            },
            "--new" => match next_value(&args, &mut index, "--new") {
                Ok(value) => new = Some(PathBuf::from(value)),
                Err(code) => return code,
            },
            "--mode" => match next_value(&args, &mut index, "--mode") {
                Ok(value) => match value.as_str() {
                    "copy" => options.mode = MigrationMode::Copy,
                    "move" => options.mode = MigrationMode::Move,
                    other => {
                        eprintln!("unknown mode: {other}");
                        return usage();
                    }
                },
                Err(code) => return code,
            },
            "--on-conflict" => match next_value(&args, &mut index, "--on-conflict") {
                Ok(value) => match value.as_str() {
                    "fail" => options.conflict_policy = ConflictPolicy::Fail,
                    "overwrite" => options.conflict_policy = ConflictPolicy::OverwriteNew,
                    other => {
                        eprintln!("unknown conflict policy: {other}");
                        return usage();
                    }
                },
                Err(code) => return code,
            },
            "--allow-corrupt" => options.allow_corrupt_legacy = true,
            "--lock-timeout-ms" => match next_value(&args, &mut index, "--lock-timeout-ms") {
                Ok(value) => match value.parse::<u64>() {
                    Ok(millis) => options.lock_timeout = Duration::from_millis(millis),
                    Err(_) => {
                        eprintln!("invalid lock timeout: {value}");
                        return usage();
                    }
                },
                Err(code) => return code,
            },
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("unknown argument: {other}");
                return usage();
            }
        }
        index += 1;
    }

    let (Some(legacy), Some(new)) = (legacy, new) else {
        eprintln!("both --legacy and --new are required");
        return usage();
    };

    match migrate_audit_directories(&legacy, &new, &options) {
        Ok(report) => {
            println!("status={}", status_name(report.status));
            println!("legacy_log={}", report.legacy_log.display());
            println!("new_log={}", report.new_log.display());
            println!("audit_log={}", file_outcome(report.audit_log));
            println!("grant_ledger={}", file_outcome(report.grant_ledger));
            println!("audit_bytes={}", report.audit_bytes);
            println!("grant_bytes={}", report.grant_bytes);
            println!("legacy_lock_present={}", report.legacy_lock_present);
            println!("new_preexisting={}", report.new_preexisting);
            if let Some(verify) = &report.audit_verification {
                println!("audit_verified={}", verify.valid);
                println!("audit_frames={}", verify.complete_frames);
                if verify.partial_tail_start.is_some() {
                    println!("audit_partial_tail=true");
                }
            }
            ExitCode::SUCCESS
        }
        Err(AuditError::MigrationConflict(message)) => {
            eprintln!("migration conflict: {message}");
            eprintln!("resolve the conflict and rerun, or pass --on-conflict overwrite");
            ExitCode::from(3)
        }
        Err(error) => {
            eprintln!("migration failed: {error}");
            ExitCode::from(1)
        }
    }
}
