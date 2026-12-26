//! Prints the frozen M0-20 pilot test-build target lists as JSON.
//!
//! The M0-17 harness compares this output with
//! `client/src/modules/pilot-targets.json` so the Rust table and the frontend
//! target list cannot drift independently.

use std::process::ExitCode;

use rete_module::manifest::Role;
use rete_module::pilot::{SharedPermission, TEST_BUILD_TARGETS, TestBuildTarget};
use rete_module::profile::BuildFeature;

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

fn string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

fn strings(values: &[&str]) -> String {
    let items: Vec<String> = values.iter().map(|value| string(value)).collect();
    format!("[{}]", items.join(","))
}

fn shared_permission(entry: &SharedPermission) -> String {
    format!(
        "{{\"permission\":{},\"shared_with\":{},\"reason\":{}}}",
        string(entry.permission),
        strings(entry.shared_with),
        string(entry.reason)
    )
}

fn target_json(target: &TestBuildTarget) -> String {
    let roles = strings(
        &target
            .roles
            .iter()
            .map(|role| role_name(*role))
            .collect::<Vec<_>>(),
    );
    let feature = BuildFeature::parse(target.feature).expect("frozen feature name");
    let units: Vec<String> = feature
        .excluded_units()
        .iter()
        .map(|unit| {
            format!(
                "[{},{}]",
                string(unit.module.as_str()),
                string(role_name(unit.role))
            )
        })
        .collect();
    let shared_permissions: Vec<String> = target
        .shared_permissions
        .iter()
        .map(shared_permission)
        .collect();
    format!(
        "{{\"module\":{},\"roles\":{},\"excluded_units\":[{}],\"cargo\":{{\"workspace\":{},\"no_default_features\":{},\"features\":{}}},\"frontend\":{{\"env\":{},\"features\":{},\"excluded_route_modules\":{}}},\"exclusive\":{{\"chunks\":{},\"module_entries\":{},\"code_paths\":{},\"actions\":{},\"commands\":{},\"config_keys\":{},\"strings\":{},\"permissions\":{},\"file_patterns\":{}}},\"m1_deferred\":{{\"commands\":{},\"config_keys\":{},\"reason\":{}}},\"shared_retained\":{{\"modules\":{},\"artifacts\":{},\"dependencies\":{},\"permissions\":[{}]}}}}",
        string(target.module),
        roles,
        units.join(","),
        string(target.cargo_workspace),
        target.cargo_no_default_features,
        strings(target.cargo_features),
        string(target.frontend_env),
        strings(target.frontend_features),
        strings(target.frontend_excluded_route_modules),
        strings(target.exclusive_chunks),
        strings(target.exclusive_module_entries),
        strings(target.exclusive_code_paths),
        strings(target.exclusive_actions),
        strings(target.exclusive_commands),
        strings(target.exclusive_config_keys),
        strings(target.exclusive_strings),
        strings(target.exclusive_permissions),
        strings(target.exclusive_file_patterns),
        strings(target.m1_deferred_commands),
        strings(target.m1_deferred_config_keys),
        string(target.m1_deferred_reason),
        strings(target.shared_modules),
        strings(target.shared_artifacts),
        strings(target.shared_dependencies),
        shared_permissions.join(","),
    )
}

fn main() -> ExitCode {
    let entries: Vec<String> = TEST_BUILD_TARGETS
        .iter()
        .map(|target| format!("{}:{}", string(target.feature), target_json(target)))
        .collect();
    println!("{{\"test_builds\":{{{}}}}}", entries.join(","));
    ExitCode::SUCCESS
}
