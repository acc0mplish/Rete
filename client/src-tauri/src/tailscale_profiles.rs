//! Parsing and validation for `tailscale switch --list --json`.

use std::collections::HashSet;

use serde_json::Value;

const MAX_PROFILES: usize = 128;
const MAX_ID_LEN: usize = 64;
const MAX_NAME_CHARS: usize = 256;

#[derive(serde::Serialize, Debug, PartialEq, Eq)]
pub(crate) struct Profile {
    pub id: String,
    pub account: String,
    pub tailnet: String,
    pub nickname: String,
    pub selected: bool,
}

pub(super) fn parse_profiles(bytes: &[u8]) -> Option<Vec<Profile>> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let entries = value.as_array()?;
    if entries.len() > MAX_PROFILES {
        return None;
    }

    let mut profiles = Vec::with_capacity(entries.len());
    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(entries.len());
    let mut saw_selected = false;

    for entry in entries {
        let obj = entry.as_object()?;

        let id = obj.get("id")?.as_str()?;
        let account = obj.get("account")?.as_str()?;
        let tailnet = obj.get("tailnet")?.as_str()?;
        let selected = obj.get("selected")?.as_bool()?;
        let nickname = match obj.get("nickname") {
            Some(field) => field.as_str()?,
            None => "",
        };

        if !valid_id(id) || !valid_name(account) || !valid_name(tailnet) || !valid_name(nickname) {
            return None;
        }

        if !seen_ids.insert(id) {
            return None;
        }

        if selected {
            if saw_selected {
                return None;
            }
            saw_selected = true;
        }

        profiles.push(Profile {
            id: id.to_owned(),
            account: account.to_owned(),
            tailnet: tailnet.to_owned(),
            nickname: nickname.to_owned(),
            selected,
        });
    }

    Some(profiles)
}

fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_ID_LEN {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    for _ in 0..MAX_NAME_CHARS {
        match chars.next() {
            Some(ch) => {
                if ch.is_control() || is_bidi_control(ch) {
                    return false;
                }
            }
            None => return true,
        }
    }
    chars.next().is_none()
}

fn is_bidi_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_empty_array() {
        assert_eq!(parse_profiles(b"[]"), Some(Vec::new()));
    }

    #[test]
    fn parses_valid_profiles() {
        let max_id = "a".repeat(64);
        let json = format!(
            r#"[
                {{"id":"Profile_1-a","account":"alice@example.com","tailnet":"example.com","nickname":"Work","selected":true}},
                {{"id":"{max_id}","account":"","tailnet":"","selected":false}}
            ]"#
        );

        let profiles = parse_profiles(json.as_bytes()).expect("valid profiles");
        assert_eq!(
            profiles,
            vec![
                Profile {
                    id: "Profile_1-a".to_owned(),
                    account: "alice@example.com".to_owned(),
                    tailnet: "example.com".to_owned(),
                    nickname: "Work".to_owned(),
                    selected: true,
                },
                Profile {
                    id: max_id,
                    account: String::new(),
                    tailnet: String::new(),
                    nickname: String::new(),
                    selected: false,
                },
            ]
        );
    }

    #[test]
    fn allows_unicode_names_up_to_limit() {
        let max_name = "한".repeat(256);
        let json = format!(
            r#"[{{"id":"p1","account":"사용@예시.테스트","tailnet":"tëst","nickname":"{max_name}","selected":false}}]"#
        );

        let profiles = parse_profiles(json.as_bytes()).expect("unicode names");
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].account, "사용@예시.테스트");
        assert_eq!(profiles[0].tailnet, "tëst");
        assert_eq!(profiles[0].nickname, max_name);

        let too_long = "한".repeat(257);
        let json = format!(
            r#"[{{"id":"p1","account":"a","tailnet":"t","nickname":"{too_long}","selected":false}}]"#
        );
        assert_eq!(parse_profiles(json.as_bytes()), None);
    }

    #[test]
    fn rejects_invalid_ids() {
        let too_long = "a".repeat(65);
        let invalid_ids = [
            String::new(),
            "-leading-flag".to_owned(),
            "_leading_underscore".to_owned(),
            "has space".to_owned(),
            "has/slash".to_owned(),
            "has.dot".to_owned(),
            "prófile".to_owned(),
            too_long,
        ];

        for id in invalid_ids {
            let json = format!(r#"[{{"id":"{id}","account":"a","tailnet":"t","selected":false}}]"#);
            assert_eq!(parse_profiles(json.as_bytes()), None, "id {id:?}");
        }
    }

    #[test]
    fn rejects_malformed_profiles() {
        let cases: &[&[u8]] = &[
            b"",
            b"{}",
            b"null",
            b"[1]",
            b"[{}]",
            br#"[{"id":"p1","account":"a","tailnet":"t"}]"#,
            br#"[{"id":"p1","account":"a","tailnet":"t","selected":"false"}]"#,
            br#"[{"id":"p1","account":"a","tailnet":"t","selected":0}]"#,
            br#"[{"id":1,"account":"a","tailnet":"t","selected":false}]"#,
            br#"[{"id":"p1","account":null,"tailnet":"t","selected":false}]"#,
            br#"[{"id":"p1","account":"a","tailnet":"t","nickname":null,"selected":false}]"#,
            br#"[{"ID":"p1","account":"a","tailnet":"t","selected":false}]"#,
        ];

        for case in cases {
            assert_eq!(
                parse_profiles(case),
                None,
                "case {:?}",
                String::from_utf8_lossy(case)
            );
        }
    }

    #[test]
    fn rejects_controls_and_bidi_overrides_in_names() {
        let newline =
            br#"[{"id":"p1","account":"a","tailnet":"t","nickname":"bad\nname","selected":false}]"#;
        assert_eq!(parse_profiles(newline), None);

        let nul = br#"[{"id":"p1","account":"a\u0000b","tailnet":"t","selected":false}]"#;
        assert_eq!(parse_profiles(nul), None);

        let del = br#"[{"id":"p1","account":"a","tailnet":"t\u007f","selected":false}]"#;
        assert_eq!(parse_profiles(del), None);

        let rlo = "[{\"id\":\"p1\",\"account\":\"a\",\"tailnet\":\"t\",\"nickname\":\"x\u{202e}y\",\"selected\":false}]";
        assert_eq!(parse_profiles(rlo.as_bytes()), None);

        let isolate = "[{\"id\":\"p1\",\"account\":\"a\",\"tailnet\":\"t\",\"nickname\":\"x\u{2066}y\",\"selected\":false}]";
        assert_eq!(parse_profiles(isolate.as_bytes()), None);
    }

    #[test]
    fn rejects_duplicate_ids() {
        let json = br#"[
            {"id":"same","account":"a","tailnet":"t","selected":false},
            {"id":"same","account":"b","tailnet":"u","selected":true}
        ]"#;
        assert_eq!(parse_profiles(json), None);
    }

    #[test]
    fn allows_at_most_one_selected_profile() {
        let two_selected = br#"[
            {"id":"one","account":"a","tailnet":"t","selected":true},
            {"id":"two","account":"b","tailnet":"u","selected":true}
        ]"#;
        assert_eq!(parse_profiles(two_selected), None);

        let none_selected = br#"[
            {"id":"one","account":"a","tailnet":"t","selected":false}
        ]"#;
        assert!(parse_profiles(none_selected).is_some());
    }

    #[test]
    fn discards_unknown_fields() {
        let json = br#"[{
            "id":"p1",
            "account":"a@example.com",
            "tailnet":"example.com",
            "nickname":"n",
            "selected":false,
            "extra":"ignored",
            "nested":{"x":[1,2,3]}
        }]"#;

        let profiles = parse_profiles(json).expect("unknown fields are ignored");
        assert_eq!(
            profiles,
            vec![Profile {
                id: "p1".to_owned(),
                account: "a@example.com".to_owned(),
                tailnet: "example.com".to_owned(),
                nickname: "n".to_owned(),
                selected: false,
            }]
        );

        let serialized = serde_json::to_value(&profiles[0]).expect("serialize");
        assert!(serialized.get("extra").is_none());
        assert!(serialized.get("nested").is_none());
    }

    #[test]
    fn enforces_max_profile_count() {
        let make = |count: usize| {
            let entries: Vec<String> = (0..count)
                .map(|i| format!(r#"{{"id":"p{i}","account":"a","tailnet":"t","selected":false}}"#))
                .collect();
            format!("[{}]", entries.join(","))
        };

        let at_limit = make(128);
        assert_eq!(
            parse_profiles(at_limit.as_bytes()).map(|profiles| profiles.len()),
            Some(128)
        );

        let over_limit = make(129);
        assert_eq!(parse_profiles(over_limit.as_bytes()), None);
    }
}
