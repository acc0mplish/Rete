//! Environment variable compatibility for the Rete rename (legacy aliases remain readable).
//!
//! New variable names use the `RETE_` prefix. The legacy `AIRHAND_` prefix is
//! accepted as a fallback for one major release; when both are set, the new
//! name wins. Build-time `option_env!` callers use [`pick_build`] with both
//! `option_env!` arguments.

use std::ffi::OsString;

/// Reads a runtime environment variable by its suffix (without the `RETE_` /
/// `AIRHAND_` prefix). The new `RETE_` value takes precedence over the legacy
/// `AIRHAND_` value.
pub(crate) fn var(suffix: &str) -> Result<String, std::env::VarError> {
    match std::env::var(format!("RETE_{suffix}")) {
        Ok(value) => Ok(value),
        Err(_) => std::env::var(format!("AIRHAND_{suffix}")),
    }
}

/// Returns a runtime environment variable as an `OsString`, preferring the new
/// `RETE_` name and falling back to the legacy `AIRHAND_` name.
pub(crate) fn var_os(suffix: &str) -> Option<OsString> {
    std::env::var_os(format!("RETE_{suffix}"))
        .or_else(|| std::env::var_os(format!("AIRHAND_{suffix}")))
}

/// Build-time equivalent of [`var`] for `option_env!` values. Empty values are
/// treated as unset, matching the previous `option_env!` handling.
pub(crate) const fn pick_build(
    primary: Option<&'static str>,
    legacy: Option<&'static str>,
) -> Option<&'static str> {
    match primary {
        Some(value) if !value.is_empty() => Some(value),
        _ => match legacy {
            Some(value) if !value.is_empty() => Some(value),
            _ => None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUFFIX_OLD: &str = "RENAME_TEST_OLD_ONLY";
    const SUFFIX_NEW: &str = "RENAME_TEST_NEW_ONLY";
    const SUFFIX_BOTH: &str = "RENAME_TEST_BOTH";
    const SUFFIX_UNSET: &str = "RENAME_TEST_UNSET";

    fn clear(suffix: &str) {
        // SAFETY: tests use distinct suffixes so no other test reads them.
        unsafe {
            std::env::remove_var(format!("RETE_{suffix}"));
            std::env::remove_var(format!("AIRHAND_{suffix}"));
        }
    }

    #[test]
    fn dual_read_old_only_new_only_both_and_unset() {
        for suffix in [SUFFIX_OLD, SUFFIX_NEW, SUFFIX_BOTH, SUFFIX_UNSET] {
            clear(suffix);
        }

        // unset
        assert!(var(SUFFIX_UNSET).is_err());
        assert_eq!(var_os(SUFFIX_UNSET), None);

        // old-only
        // SAFETY: distinct suffix and single-threaded section per key.
        unsafe { std::env::set_var(format!("AIRHAND_{SUFFIX_OLD}"), "old") };
        assert_eq!(var(SUFFIX_OLD).unwrap(), "old");
        assert_eq!(var_os(SUFFIX_OLD).unwrap(), OsString::from("old"));

        // new-only
        // SAFETY: distinct suffix.
        unsafe { std::env::set_var(format!("RETE_{SUFFIX_NEW}"), "new") };
        assert_eq!(var(SUFFIX_NEW).unwrap(), "new");
        assert_eq!(var_os(SUFFIX_NEW).unwrap(), OsString::from("new"));

        // both: new wins
        // SAFETY: distinct suffix.
        unsafe {
            std::env::set_var(format!("AIRHAND_{SUFFIX_BOTH}"), "old");
            std::env::set_var(format!("RETE_{SUFFIX_BOTH}"), "new");
        }
        assert_eq!(var(SUFFIX_BOTH).unwrap(), "new");
        assert_eq!(var_os(SUFFIX_BOTH).unwrap(), OsString::from("new"));

        for suffix in [SUFFIX_OLD, SUFFIX_NEW, SUFFIX_BOTH] {
            clear(suffix);
        }
    }

    #[test]
    fn build_time_pick_prefers_new_non_empty_value() {
        assert_eq!(pick_build(Some("new"), Some("old")), Some("new"));
        assert_eq!(pick_build(None, Some("old")), Some("old"));
        assert_eq!(pick_build(Some(""), Some("old")), Some("old"));
        assert_eq!(pick_build(Some("new"), None), Some("new"));
        assert_eq!(pick_build(Some(""), Some("")), None);
        assert_eq!(pick_build(None, None), None);
    }
}
