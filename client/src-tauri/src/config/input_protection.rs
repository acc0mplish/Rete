use std::{io, path::Path};

use toml_edit::DocumentMut;
use tracing::error;

use super::{Settings, parse};

const KEY: &str = "require_input_protection";

pub(super) fn required(doc: &DocumentMut) -> bool {
    match doc.get(KEY) {
        None => false,
        Some(item) => item.as_bool().unwrap_or(true),
    }
}

pub(super) fn preserve(source: &DocumentMut, target: &mut DocumentMut) {
    if let Some(item) = source.get(KEY) {
        target.insert(KEY, item.clone());
    }
}

pub(super) fn load(path: &Path, read: io::Result<String>) -> Settings {
    match read {
        Ok(text) => match parse(&text) {
            Ok(settings) => return settings,
            Err(e) => error!("{}: {e:#}; requiring input protection", path.display()),
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Settings::default(),
        Err(e) => error!("can't read {}: {e}; requiring input protection", path.display()),
    }
    Settings {
        require_input_protection: true,
        ..Settings::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{put_check_updates, regenerate};

    const CASES: &[(&str, bool)] = &[
        ("", false),
        ("require_input_protection = false", false),
        ("require_input_protection = true", true),
        ("require_input_protection = 'false'", true),
        ("require_input_protection = 0", true),
        ("require_input_protection = []", true),
        ("require_input_protection = {}", true),
        ("[require_input_protection]\nenabled = false", true),
        ("[[require_input_protection]]\nenabled = false", true),
    ];

    #[test]
    fn parses_only_top_level_boolean_and_defaults_when_absent() {
        for &(text, expected) in CASES {
            assert_eq!(parse(text).unwrap().require_input_protection, expected, "{text}");
        }
        let nested = "[host]\nrequire_input_protection = true";
        assert!(!parse(nested).unwrap().require_input_protection);
    }

    #[test]
    fn preserves_setting_through_regeneration_rewrite_and_reload() {
        let path = Path::new("synthetic.toml");
        for &(text, expected) in CASES {
            let source: DocumentMut = text.parse().unwrap();
            let regenerated = regenerate(Some(text)).unwrap();
            let mut copy: DocumentMut = regenerated.to_string().parse().unwrap();
            put_check_updates(&mut copy, false);
            assert_eq!(
                copy.get(KEY).map(ToString::to_string),
                source.get(KEY).map(ToString::to_string),
                "{text}"
            );
            let settings = load(path, Ok(copy.to_string()));
            assert_eq!(settings.require_input_protection, expected, "{text}");
            assert!(!settings.check_updates);
        }
    }

    #[test]
    fn startup_load_requires_protection_when_config_cannot_be_parsed_or_read() {
        let path = Path::new("synthetic.toml");
        let missing = Err(io::ErrorKind::NotFound.into());
        assert!(!load(path, missing).require_input_protection);
        for text in [
            "require_input_protection =",
            "require_input_protection = true\nrequire_input_protection = false",
        ] {
            assert!(parse(text).is_err());
            assert!(load(path, Ok(text.into())).require_input_protection);
        }
        for kind in [io::ErrorKind::InvalidData, io::ErrorKind::PermissionDenied] {
            assert!(load(path, Err(kind.into())).require_input_protection);
        }
    }
}
