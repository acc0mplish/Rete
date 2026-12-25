//! Minimal `crate::winsvc` stand-in for the `profile-agent` build.
//!
//! `winsvc/` belongs to `host.winsvc`, which the agent seed excludes. Windows
//! terminal spawning queries `is_agent()`; the agent build runs in-process.

#![allow(dead_code)]

/// Whether this process is the service-side host agent.
pub fn is_agent() -> bool {
    false
}
