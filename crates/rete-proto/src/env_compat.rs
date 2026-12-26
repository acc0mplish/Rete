//! One-major environment-variable compatibility helper for the `RETE_*` rename.
//!
//! New configuration names use the `RETE_` prefix. During the one-major
//! compatibility window each read falls back to the legacy `AIRHAND_*` name
//! when the primary variable is unset or blank. The primary value wins when
//! both are set.

/// Prefix of the new primary environment variables.
pub const PRIMARY_PREFIX: &str = "RETE_";
/// Prefix of the legacy environment variables accepted for one major.
pub const LEGACY_PREFIX: &str = "AIRHAND_";

fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

/// Returns the legacy environment variable name corresponding to a `RETE_*`
/// primary name (`RETE_LISTEN` -> `AIRHAND_LISTEN`).
pub fn legacy_alias_name(primary: &str) -> Option<String> {
    primary
        .strip_prefix(PRIMARY_PREFIX)
        .map(|suffix| format!("{LEGACY_PREFIX}{suffix}"))
}

/// Resolves a primary/legacy environment pair through an explicit lookup
/// function. The primary value wins when both are set; blank values fall
/// through to the legacy name.
pub fn resolve_pair_with<F>(primary: &str, legacy: &str, lookup: F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(value) = non_blank(lookup(primary)) {
        return Some(value);
    }
    non_blank(lookup(legacy))
}

/// Resolves a `RETE_*` environment variable with its `AIRHAND_*` legacy
/// fallback from the process environment.
///
/// Panics if `primary` does not start with `RETE_` so a misspelled name cannot
/// silently skip the legacy fallback.
pub fn var(primary: &str) -> Option<String> {
    let legacy = legacy_alias_name(primary)
        .unwrap_or_else(|| panic!("primary environment variable must start with RETE_: {primary}"));
    resolve_pair_with(primary, &legacy, |key| std::env::var(key).ok())
}

/// Resolves a `RETE_*` environment variable with its `AIRHAND_*` legacy
/// fallback, or returns `default` when neither is set or both are blank.
pub fn var_or(primary: &str, default: &str) -> String {
    var(primary).unwrap_or_else(|| default.to_owned())
}

/// Parses a numeric `RETE_*` environment variable with its `AIRHAND_*`
/// legacy fallback and `default`.
pub fn var_usize(primary: &str, default: usize) -> usize {
    var(primary)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        let map: HashMap<&str, &str> = pairs.iter().copied().collect();
        move |key| map.get(key).map(|value| (*value).to_owned())
    }

    #[test]
    fn legacy_alias_name_maps_rete_prefix_to_airhand_prefix() {
        assert_eq!(
            legacy_alias_name("RETE_LISTEN").as_deref(),
            Some("AIRHAND_LISTEN")
        );
        assert_eq!(
            legacy_alias_name("RETE_DB_MIGRATE_FROM").as_deref(),
            Some("AIRHAND_DB_MIGRATE_FROM")
        );
        assert_eq!(legacy_alias_name("LISTEN"), None);
    }

    #[test]
    fn dual_read_prefers_new_then_old_and_handles_unset_and_blank() {
        // New-only.
        assert_eq!(
            resolve_pair_with(
                "RETE_LISTEN",
                "AIRHAND_LISTEN",
                lookup(&[("RETE_LISTEN", "new")])
            ),
            Some("new".to_owned())
        );
        // Old-only.
        assert_eq!(
            resolve_pair_with(
                "RETE_LISTEN",
                "AIRHAND_LISTEN",
                lookup(&[("AIRHAND_LISTEN", "old")])
            ),
            Some("old".to_owned())
        );
        // Both set: new wins.
        assert_eq!(
            resolve_pair_with(
                "RETE_LISTEN",
                "AIRHAND_LISTEN",
                lookup(&[("RETE_LISTEN", "new"), ("AIRHAND_LISTEN", "old")])
            ),
            Some("new".to_owned())
        );
        // Neither set.
        assert_eq!(
            resolve_pair_with("RETE_LISTEN", "AIRHAND_LISTEN", lookup(&[])),
            None
        );
        // Blank primary falls back to old; blank old is treated as unset.
        assert_eq!(
            resolve_pair_with(
                "RETE_LISTEN",
                "AIRHAND_LISTEN",
                lookup(&[("RETE_LISTEN", "  "), ("AIRHAND_LISTEN", "old")])
            ),
            Some("old".to_owned())
        );
        assert_eq!(
            resolve_pair_with(
                "RETE_LISTEN",
                "AIRHAND_LISTEN",
                lookup(&[("RETE_LISTEN", ""), ("AIRHAND_LISTEN", " \t ")])
            ),
            None
        );
    }

    #[test]
    fn process_env_reads_new_primary_and_legacy_fallback() {
        let primary = "RETE_ENV_COMPAT_TEST_VALUE";
        let legacy = "AIRHAND_ENV_COMPAT_TEST_VALUE";
        // SAFETY: this test uses a unique name pair and serializes its own mutation.
        unsafe {
            std::env::remove_var(primary);
            std::env::remove_var(legacy);
        }
        assert_eq!(var(primary), None);

        unsafe { std::env::set_var(legacy, "legacy-only") };
        assert_eq!(var(primary).as_deref(), Some("legacy-only"));

        unsafe { std::env::set_var(primary, "new-primary") };
        assert_eq!(var(primary).as_deref(), Some("new-primary"));

        unsafe { std::env::remove_var(primary) };
        unsafe { std::env::remove_var(legacy) };
        assert_eq!(var_or(primary, "fallback"), "fallback");
    }
}
