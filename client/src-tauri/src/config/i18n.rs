//! UI language: English.
//!
//! The console, tray, dialogs and generated `config.toml` notes are English.
//! `language` in `config.toml` accepts `"en"` only; the console reads the
//! injected code (`window.__RETE_LANG__`), and logs are always English.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub enum Lang {
    En = 1,
}

impl Lang {
    /// Frontend and configuration code (`"en"`).
    pub fn code(self) -> &'static str {
        match self {
            Lang::En => "en",
        }
    }

    /// Inverse of [`Lang::code`] (the `language` in `config.toml`); `None` when unknown.
    pub fn from_code(code: &str) -> Option<Lang> {
        match code.trim() {
            "en" => Some(Lang::En),
            _ => None,
        }
    }
}

pub fn current() -> Lang {
    Lang::En
}

/// Kept for the tray/service language command; there is only one locale left.
pub fn set(_lang: Lang) -> bool {
    false
}

/// Format a user-facing string. Kept as `tr!` so existing call sites stay local.
macro_rules! tr {
    ($($args:tt)*) => {
        format!($($args)*)
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The `language` in `config.toml` accepts only `"en"`.
    #[test]
    fn codes() {
        assert_eq!(Lang::En.code(), "en");
        assert_eq!(Lang::from_code("en"), Some(Lang::En));
        assert_eq!(Lang::from_code(" en "), Some(Lang::En));
        for c in ["", "zh", "zh-CN", "EN", "system"] {
            assert_eq!(Lang::from_code(c), None, "{c}");
        }
    }

    #[test]
    fn formatting_is_english() {
        assert_eq!(current(), Lang::En);
        assert!(!set(Lang::En));
        assert_eq!(tr!("English {}", 1), "English 1");
        let n = 2;
        assert_eq!(tr!("English {n}"), "English 2");
    }
}
