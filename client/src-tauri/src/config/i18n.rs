//! Process-local UI language selection.
//!
//! The default is English. Startup can apply an explicit `"en"` or `"ko"`
//! selection from `config.toml`. The console reads the injected code
//! (`window.__RETE_LANG__`).

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum Lang {
    #[serde(rename = "en")]
    En = 1,
    #[serde(rename = "ko")]
    Ko = 2,
}

impl Lang {
    /// Stable frontend and configuration code (`"en"` or `"ko"`).
    pub fn code(self) -> &'static str {
        match self {
            Lang::En => "en",
            Lang::Ko => "ko",
        }
    }

    /// Inverse of [`Lang::code`] (the `language` in `config.toml`); `None` when unknown.
    pub fn from_code(code: &str) -> Option<Lang> {
        match code.trim() {
            "en" => Some(Lang::En),
            "ko" => Some(Lang::Ko),
            _ => None,
        }
    }
}

// The selection is independent of other process state.
static KOREAN: AtomicBool = AtomicBool::new(false);

pub fn current() -> Lang {
    if KOREAN.load(Ordering::Relaxed) {
        Lang::Ko
    } else {
        Lang::En
    }
}

/// Update the process-local selection. Returns whether the language changed.
pub fn set(lang: Lang) -> bool {
    let korean = match lang {
        Lang::En => false,
        Lang::Ko => true,
    };
    KOREAN.swap(korean, Ordering::Relaxed) != korean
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

    #[test]
    fn codes() {
        assert_eq!(Lang::En as u8, 1);
        assert_eq!(Lang::Ko as u8, 2);
        for (lang, code) in [(Lang::En, "en"), (Lang::Ko, "ko")] {
            assert_eq!(lang.code(), code);
            assert_eq!(Lang::from_code(code), Some(lang));
            assert_eq!(Lang::from_code(&format!(" {code} ")), Some(lang));
            let json = format!("\"{code}\"");
            assert_eq!(serde_json::to_string(&lang).unwrap(), json);
            assert_eq!(serde_json::from_str::<Lang>(&json).unwrap(), lang);
        }
        for c in ["", "zh", "zh-CN", "EN", "KO", "system"] {
            assert_eq!(Lang::from_code(c), None, "{c}");
        }
    }

    #[test]
    fn selection_reports_only_changes() {
        assert_eq!(current(), Lang::En);
        assert!(!set(Lang::En));
        assert!(set(Lang::Ko));
        assert_eq!(std::thread::spawn(current).join().unwrap(), Lang::Ko);
        assert!(!set(Lang::Ko));
        assert!(set(Lang::En));
        assert_eq!(current(), Lang::En);
    }

    #[test]
    fn formatting_is_english() {
        assert_eq!(tr!("English {}", 1), "English 1");
        let n = 2;
        assert_eq!(tr!("English {n}"), "English 2");
    }
}
