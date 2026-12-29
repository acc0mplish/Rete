#[cfg(rete_managed_otp_policy)]
use super::Action;

#[cfg(rete_managed_otp_policy)]
pub(super) const INIT_SCRIPT: &str = concat!(
    "window.__RETE_NATIVE_OTP_POLICY__ = \"",
    env!("RETE_NATIVE_OTP_POLICY"),
    "\";"
);

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PermissionPane {
    /// 屏幕与系统录音
    Screen,
    /// 辅助功能
    Input,
    #[cfg(all(
        target_os = "macos",
        feature = "profile-full",
        not(feature = "profile-controller")
    ))]
    ReviewScreen,
    #[cfg(all(
        target_os = "macos",
        feature = "profile-full",
        not(feature = "profile-controller")
    ))]
    ReviewInput,
}

#[cfg(rete_managed_otp_policy)]
pub(super) fn dispatch(label: &str, action: &Action) -> Option<Result<(), crate::Problem>> {
    use crate::totp::owner;

    let accepted = match action {
        Action::PrepareOtpAccess { request_id } => {
            label == crate::CONSOLE && owner::prepare(*request_id)
        }
        Action::DropOtpAccess => label == crate::CONSOLE && owner::revoke(),
        _ => return None,
    };
    Some(accepted.then_some(()).ok_or(crate::Problem::NoSession))
}

#[cfg(rete_managed_otp_policy)]
pub(crate) fn on_page_load(_: tauri::WebviewWindow, payload: tauri::webview::PageLoadPayload<'_>) {
    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
        crate::totp::owner::revoke();
    }
}

#[cfg(test)]
mod tests {
    use crate::totp::owner::RequestId;

    const FIRST: &str = "00000000-0000-4000-8000-000000000001";

    #[test]
    fn only_canonical_uuid_v4_is_accepted() {
        for invalid in [
            "",
            "00000000-0000-4000-A000-000000000002",
            "00000000-0000-5000-8000-000000000001",
            "00000000-0000-4000-c000-000000000001",
            "00000000000040008000000000000001",
            "00000000-0000-4000-8000-00000000000g",
        ] {
            assert!(RequestId::parse(invalid).is_none());
        }
        assert_eq!(
            format!("{:?}", RequestId::parse(FIRST).unwrap()),
            "<redacted>"
        );
    }

    #[cfg(rete_managed_otp_policy)]
    #[test]
    fn otp_action_uses_explicit_camel_case_and_rejects_other_windows() {
        use super::{Action, dispatch};
        use serde_json::{from_value, json};

        let prepare = from_value::<Action>(json!({
            "cmd": "prepareOtpAccess",
            "requestId": FIRST,
        }))
        .unwrap();
        assert!(matches!(prepare, Action::PrepareOtpAccess { .. }));
        assert!(
            from_value::<Action>(json!({
                "cmd": "prepareOtpAccess",
                "request_id": FIRST,
            }))
            .is_err()
        );
        let drop_access = from_value::<Action>(json!({ "cmd": "dropOtpAccess" })).unwrap();
        assert!(matches!(drop_access, Action::DropOtpAccess));
        for action in [prepare, drop_access] {
            assert!(matches!(
                dispatch("other", &action),
                Some(Err(crate::Problem::NoSession))
            ));
        }
    }
}
