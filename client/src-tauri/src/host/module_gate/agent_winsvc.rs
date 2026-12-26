//! Minimal `crate::winsvc` stand-in for the `profile-agent` build.
//!
//! `winsvc/` belongs to `host.winsvc`, which the agent seed excludes. Windows
//! role-dependent host paths (SYSTEM audit scope and the terminal helper
//! spawn) query `is_agent()`; the `profile-agent` build is the headless agent
//! role by construction, so it reports the agent branch.

#![allow(dead_code)]

/// Whether this process is the service-side host agent.
pub fn is_agent() -> bool {
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn profile_agent_reports_agent_role() {
        assert!(super::is_agent());
    }
}
