// 发布版不显示控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_build;

use std::process::ExitCode;

fn main() -> ExitCode {
    match desktop_build::print_if_requested(std::env::args_os().skip(1), desktop_build::print) {
        Ok(false) => rete_lib::run(),
        Ok(true) => {}
        Err(_) => return ExitCode::FAILURE,
    }
    ExitCode::SUCCESS
}
