//! Module feature gate skeleton for build profiles (M0-17).
//!
//! The profile matrix harness and artifact inspection definitions consume the
//! Cargo feature names declared in `client/src-tauri/Cargo.toml`. Removing the
//! module code itself lands with each module pilot; this skeleton keeps the
//! build profile names and test-build exclusions addressable from Rust so the
//! later gates attach to one place.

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
