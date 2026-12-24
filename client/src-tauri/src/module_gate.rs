//! Module feature gate skeleton for build profiles (M0-17).
//!
//! The profile matrix harness and artifact inspection definitions consume the
//! Cargo feature names declared in `client/src-tauri/Cargo.toml`. M0-20 attaches
//! the terminal and mic pilots to these features; the frozen build/check target
//! lists live in `airhand_module::pilot` and are mirrored for the frontend in
//! `client/src/modules/pilot-targets.json`.

/// Active profile marker from the client Cargo features.
pub const ACTIVE_PROFILE: &str = if cfg!(feature = "profile-controller") {
    "controller"
} else if cfg!(feature = "profile-agent") {
    "agent"
} else {
    "full"
};

/// True when the `test-no-terminal` feature is enabled.
pub const TEST_NO_TERMINAL: bool = cfg!(feature = "test-no-terminal");

/// True when the `test-no-mic` feature is enabled.
pub const TEST_NO_MIC: bool = cfg!(feature = "test-no-mic");

/// True when the remote terminal module is compiled into this build.
pub const TERMINAL_INCLUDED: bool = !TEST_NO_TERMINAL;

/// True when the microphone module is compiled into this build.
pub const MIC_INCLUDED: bool = !TEST_NO_MIC;
