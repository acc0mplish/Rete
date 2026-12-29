use super::*;
use rete_proto::session::{Annotation, VirtualDisplaySettings};

fn size() -> TermSize {
    TermSize { cols: 80, rows: 24 }
}

#[test]
fn every_module_backed_command_maps_to_its_manifest_module() {
    let cases = [
        (
            Command::Application {
                sid: 1,
                window: None,
                size: None,
            },
            Some("app.remote"),
        ),
        (
            Command::Audio {
                sid: 1,
                enabled: true,
            },
            Some("media.audio"),
        ),
        (
            Command::HostMute { sid: 1, on: true },
            Some("session.host-mute"),
        ),
        (
            Command::Mic {
                sid: 1,
                enabled: true,
            },
            Some("media.mic"),
        ),
        (
            Command::Camera {
                sid: 1,
                generation: 1,
            },
            Some("media.camera"),
        ),
        (
            Command::Annotate {
                sid: 1,
                generation: 1,
                action: Annotation::Clear,
            },
            Some("session.annotation"),
        ),
        (
            Command::Privacy { sid: 1, on: true },
            Some("display.privacy"),
        ),
        (
            Command::Extend { sid: 1, on: true },
            Some("display.extension"),
        ),
        (
            Command::OrientExtension {
                sid: 1,
                landscape: true,
            },
            Some("display.extension"),
        ),
        (
            Command::PositionExtension {
                sid: 1,
                position: ExtensionPosition::Left,
            },
            Some("display.extension"),
        ),
        (
            Command::VirtualDisplay {
                sid: 1,
                settings: VirtualDisplaySettings::default(),
            },
            Some("display.virtual"),
        ),
        (
            Command::VirtualLayout {
                sid: 1,
                monitors: Vec::new(),
            },
            Some("display.virtual"),
        ),
        (
            Command::Clipboard {
                sid: 1,
                text: "x".into(),
            },
            Some("clipboard.text-image"),
        ),
        (
            Command::TerminalOpen {
                sid: 1,
                term: 1,
                size: size(),
                resume: None,
            },
            Some("terminal"),
        ),
        (
            Command::TerminalInput {
                sid: 1,
                term: 1,
                data: "x".into(),
            },
            Some("terminal"),
        ),
        (
            Command::TerminalResize {
                sid: 1,
                term: 1,
                size: size(),
            },
            Some("terminal"),
        ),
        (
            Command::TerminalAck {
                sid: 1,
                term: 1,
                offset: 0,
            },
            Some("terminal"),
        ),
        (Command::TerminalClose { sid: 1, term: 1 }, Some("terminal")),
        (Command::ViewOnly { sid: 1, on: true }, None),
        (
            Command::Settings {
                sid: 1,
                settings: QualitySettings::default(),
            },
            None,
        ),
        (Command::Keyframe { sid: 1, stream: 0 }, None),
        (
            Command::View {
                sid: 1,
                streams: vec![],
            },
            None,
        ),
        (Command::Display { sid: 1, index: 0 }, None),
        (
            Command::Ack {
                sid: 1,
                seq: 1,
                stream: 0,
            },
            None,
        ),
        (Command::Disconnect { sid: 1 }, None),
        (
            Command::Input {
                sid: 1,
                events: vec![InputEvent::ReleaseAll],
            },
            None,
        ),
    ];
    for (command, expected) in cases {
        assert_eq!(command_module(&command), expected, "{command:?}");
    }
}

#[tokio::test]
async fn teardown_waits_for_task_drop_and_rejects_lost_completion() {
    let (dropped, mut observed) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _guard = dropped;
        std::future::pending::<()>().await;
    });
    let (done, rx) = watch::channel(false);
    let retry = rx.clone();
    let cleanup = tokio::spawn(async move {
        stop_transport(task).await;
        assert!(matches!(
            observed.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        done.send_replace(true);
    });
    ControllerService::wait_disconnect(Some(rx)).await.unwrap();
    assert!(*retry.borrow());
    ControllerService::wait_disconnect(Some(retry)).await.unwrap();
    cleanup.await.unwrap();
    let (lost, rx) = watch::channel(false);
    drop(lost);
    assert!(ControllerService::wait_disconnect(Some(rx)).await.is_err());
}
