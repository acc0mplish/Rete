//! Environment-variable helpers for the `RETE_*` configuration names.
//!
//! Reads only the `RETE_*` name supplied by the caller; blank values are
//! treated as unset.

/// Prefix of the environment variables accepted by these helpers.
pub const PREFIX: &str = "RETE_";

fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

/// Reads a `RETE_*` environment variable, treating unset or blank as `None`.
///
/// Panics if `name` does not start with `RETE_` so a misspelled name is caught
/// immediately.
pub fn var(name: &str) -> Option<String> {
    assert!(
        name.starts_with(PREFIX),
        "environment variable must start with RETE_: {name}"
    );
    non_blank(std::env::var(name).ok())
}

/// Reads a `RETE_*` environment variable, or returns `default` when unset or
/// blank.
pub fn var_or(name: &str, default: &str) -> String {
    var(name).unwrap_or_else(|| default.to_owned())
}

/// Parses a numeric `RETE_*` environment variable, or returns `default` when
/// unset, blank or not a valid integer.
pub fn var_usize(name: &str, default: usize) -> usize {
    var(name)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_validation_rejects_non_rete_names() {
        assert_eq!(PREFIX, "RETE_");
        assert!(std::panic::catch_unwind(|| var("LISTEN")).is_err());
    }

    #[test]
    fn process_env_reads_primary_name_and_treats_blank_as_unset() {
        let name = "RETE_ENV_COMPAT_TEST_VALUE";
        // SAFETY: this test uses a unique name and serializes its own mutation.
        unsafe {
            std::env::remove_var(name);
        }
        assert_eq!(var(name), None);
        assert_eq!(var_or(name, "fallback"), "fallback");
        assert_eq!(var_usize(name, 7), 7);

        unsafe { std::env::set_var(name, "  ") };
        assert_eq!(var(name), None);
        assert_eq!(var_or(name, "fallback"), "fallback");

        unsafe { std::env::set_var(name, "42") };
        assert_eq!(var(name).as_deref(), Some("42"));
        assert_eq!(var_or(name, "fallback"), "42");
        assert_eq!(var_usize(name, 7), 42);

        unsafe { std::env::set_var(name, "not-a-number") };
        assert_eq!(var_usize(name, 7), 7);

        unsafe { std::env::remove_var(name) };
        assert_eq!(var(name), None);
    }
}
