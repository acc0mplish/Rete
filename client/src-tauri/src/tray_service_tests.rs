use super::{attention_label, headline};
use crate::i18n::Lang;
use crate::status::{AppStatus, Permissions, ServicePhase, ServiceStatus};
use rete_link::ServerState;

#[test]
fn service_phases_localize_and_preserve_attention_precedence() {
    let mut st = AppStatus::default();
    st.host.server = ServerState::Connected;
    st.host.code = Some(12345);
    st.host.pairing_locked = true;
    for (phase, en, ko) in [
        (
            ServicePhase::Unknown,
            "Checking host service status…",
            "호스트 서비스 상태 확인 중…",
        ),
        (
            ServicePhase::Stopped,
            "Host service isn't running",
            "호스트 서비스가 실행 중이 아닙니다",
        ),
        (
            ServicePhase::Starting,
            "Host service is starting…",
            "호스트 서비스 시작 중…",
        ),
        (
            ServicePhase::Elsewhere,
            "A different console session is active. Check Rete in that session.",
            "다른 콘솔 세션이 활성 상태입니다. 해당 세션에서 Rete를 확인하세요.",
        ),
        (
            ServicePhase::NoConsole,
            "Checking for an attached console session…",
            "연결된 콘솔 세션 확인 중…",
        ),
    ] {
        for (lang, expected, code, stopped, permissions, pairing) in [
            (
                Lang::En,
                en,
                "Control code  012 345",
                "⚠ Host service is stopped. Open Rete",
                "⚠ Screen recording and input permissions are missing. Open Rete",
                "⚠ Pairing is paused. Open Rete",
            ),
            (
                Lang::Ko,
                ko,
                "제어 코드  012 345",
                "⚠ 호스트 서비스가 중지되었습니다. Rete 열기",
                "⚠ 화면 기록 및 입력 권한이 필요합니다. Rete 열기",
                "⚠ 페어링이 일시 중지되었습니다. Rete 열기",
            ),
        ] {
            st.service = Some(ServiceStatus {
                connected: false,
                phase,
                autostart: true,
            });
            st.missing_permissions = None;
            let stopped = (phase == ServicePhase::Stopped).then_some(stopped);
            assert_eq!(headline(&st, lang), expected);
            assert_eq!(attention_label(&st, lang).as_deref(), stopped);

            st.missing_permissions = Some(Permissions {
                screen: true,
                input: true,
            });
            assert_eq!(
                attention_label(&st, lang).as_deref(),
                stopped.or(Some(permissions))
            );

            st.service.as_mut().unwrap().connected = true;
            assert_eq!(headline(&st, lang), code);
            assert_eq!(attention_label(&st, lang).as_deref(), Some(permissions));
            st.missing_permissions = None;
            assert_eq!(attention_label(&st, lang).as_deref(), Some(pairing));
        }
    }
}
