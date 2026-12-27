//! Environment variable helpers for the `RETE_` prefix.
//!
//! Runtime variables use the `RETE_` prefix. Build-time `option_env!` callers
//! use [`pick_build`] so empty values are treated as unset.

use std::ffi::OsString;

/// Reads a runtime environment variable by its suffix (without the `RETE_`
/// prefix).
pub(crate) fn var(suffix: &str) -> Result<String, std::env::VarError> {
    std::env::var(format!("RETE_{suffix}"))
}

/// Returns a runtime environment variable as an `OsString`.
pub(crate) fn var_os(suffix: &str) -> Option<OsString> {
    std::env::var_os(format!("RETE_{suffix}"))
}

/// Build-time helper for `option_env!` values. Empty values are treated as
/// unset.
pub(crate) const fn pick_build(primary: Option<&'static str>) -> Option<&'static str> {
    match primary {
        Some(value) if !value.is_empty() => Some(value),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUFFIX_SET: &str = "RENAME_TEST_SET";
    const SUFFIX_UNSET: &str = "RENAME_TEST_UNSET";

    fn clear(suffix: &str) {
        // SAFETY: tests use distinct suffixes so no other test reads them.
        unsafe {
            std::env::remove_var(format!("RETE_{suffix}"));
        }
    }

    #[test]
    fn reads_rete_prefixed_variables_only() {
        for suffix in [SUFFIX_SET, SUFFIX_UNSET] {
            clear(suffix);
        }

        // unset
        assert!(var(SUFFIX_UNSET).is_err());
        assert_eq!(var_os(SUFFIX_UNSET), None);

        // set
        // SAFETY: distinct suffix and single-threaded section per key.
        unsafe { std::env::set_var(format!("RETE_{SUFFIX_SET}"), "value") };
        assert_eq!(var(SUFFIX_SET).unwrap(), "value");
        assert_eq!(var_os(SUFFIX_SET).unwrap(), OsString::from("value"));

        clear(SUFFIX_SET);
    }

    #[test]
    fn build_time_pick_uses_non_empty_value() {
        assert_eq!(pick_build(Some("value")), Some("value"));
        assert_eq!(pick_build(Some("")), None);
        assert_eq!(pick_build(None), None);
    }
}
