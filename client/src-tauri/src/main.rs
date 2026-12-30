// 发布版不显示控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_build;
mod feature_status;
mod windows_readiness;

use std::io;
use std::process::ExitCode;

fn main() -> ExitCode {
    windows_readiness::dispatch(
        std::env::args_os().skip(1),
        rete_lib::windows_install_readiness,
        windows_readiness::sampled_at,
        io::stdout().lock(),
        run_standard,
    )
}

fn run_standard() -> ExitCode {
    match desktop_build::print_if_requested(std::env::args_os().skip(1), desktop_build::print) {
        Ok(false) => {}
        Ok(true) => return ExitCode::SUCCESS,
        Err(_) => return ExitCode::FAILURE,
    }

    match feature_status::watch_if_requested(
        std::env::args_os().skip(1),
        rete_lib::feature_host_permissions,
        io::stdout().lock(),
    ) {
        Ok(false) => {}
        Ok(true) => return ExitCode::SUCCESS,
        Err(_) => return ExitCode::FAILURE,
    }

    let feature_status = feature_status::print_if_requested(
        std::env::args_os().skip(1),
        rete_lib::feature_host_permissions,
        io::stdout().lock(),
    );
    match feature_status {
        Ok(false) => rete_lib::run(),
        Ok(true) => {}
        Err(_) => return ExitCode::FAILURE,
    }
    ExitCode::SUCCESS
}
