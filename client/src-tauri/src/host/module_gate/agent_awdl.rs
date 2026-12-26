//! Minimal `crate::awdl` surface for the `profile-agent` build.
//!
//! `awdl/` is the `system.awdl` host-only code path, which the agent seed
//! excludes. The headless agent does not create AWDL sessions; `status.rs`
//! still reads the view while building its host status model.

#![allow(dead_code)]

/// AWDL helper installation state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Installed {
    Yes,
    No,
    Outdated,
}

/// Status view of the "pause AWDL" host toggle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub enabled: bool,
    pub installed: Installed,
    pub paused: bool,
    pub error: Option<String>,
    pub busy: bool,
}

/// Current view (AWDL is not available in the headless agent profile).
pub fn view() -> View {
    View {
        enabled: false,
        installed: Installed::No,
        paused: false,
        error: None,
        busy: false,
    }
}
