use serde::Serialize;

#[derive(Serialize)]
pub(super) struct MacPermissionCheck {
    screen: bool,
    input: bool,
    #[serde(rename = "screenDenied", skip_serializing_if = "Option::is_none")]
    screen_denied: Option<bool>,
}

impl MacPermissionCheck {
    pub(super) fn new(screen: bool, input: bool, screen_denied: bool) -> Self {
        Self {
            screen,
            input,
            screen_denied: (!screen && screen_denied).then_some(true),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::MacPermissionCheck;
    use serde_json::{json, to_value};

    #[test]
    fn denial_is_serialized_only_with_explicit_evidence_and_screen_unavailable() {
        for input in [false, true] {
            for (screen, screen_denied, expected) in [
                (false, false, json!({ "screen": false, "input": input })),
                (true, false, json!({ "screen": true, "input": input })),
                (true, true, json!({ "screen": true, "input": input })),
                (
                    false,
                    true,
                    json!({ "screen": false, "input": input, "screenDenied": true }),
                ),
            ] {
                assert_eq!(
                    to_value(MacPermissionCheck::new(screen, input, screen_denied)).unwrap(),
                    expected
                );
            }
        }
    }
}
