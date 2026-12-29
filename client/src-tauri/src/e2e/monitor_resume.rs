use super::*;
use rete_proto::session::{DisplayInfo, MouseButton, StreamView};
use std::{fs, process::Stdio};
use tokio::{process::Command, time::{sleep, timeout}};

mod isolation;
mod korean;
mod link;

const STAGE: Duration = Duration::from_secs(15);
const WEV_LOG: &str = "/tmp/rete-wlr-346/wev.log";
#[tokio::test(flavor = "multi_thread")]
#[ignore = "Requires an isolated headless Sway container with wev and a local relay"]
async fn isolated_wlr_resume() {
    let coordinates = isolation::check();
    crate::config::TEST_PATH.with(|path| {
        *path.borrow_mut() = Some("/tmp/rete-wlr-346/config.toml".into());
    });
    use crate::config::{self, wayland};
    assert!(config::settings().wayland_mode == wayland::Mode::Wlr);
    assert!(wayland::current() == wayland::Mode::Wlr);
    config::TEST_PATH.with(|path| *path.borrow_mut() = None);
    assert!(config::link().server == crate::build_info::BASE_DEFAULT_SERVER, "unexpected relay");
    timeout(Duration::from_secs(90), roundtrip(coordinates))
        .await
        .expect("isolated reconnect timed out");
}

async fn signal() -> Signal {
    timeout(
        STAGE,
        rete_link::net::connect_signal(&crate::config::link(), Role::Controller, None),
    )
    .await
    .expect("relay connection timed out")
    .unwrap_or_else(|_| panic!("relay connection failed"))
}

async fn roundtrip(coordinates: (f32, f32)) {
    let hub = status::new_hub();
    let host = HostService::start(hub.clone(), HostCode::default());
    let (code, pairing) = wait_host(&hub).await;
    let me = Identity::generate();
    let mut first = signal().await;
    let (router, routing) = Router::start(&first.conn);
    let (mut session, resume) =
        link::open(&mut first, &router, &me, code, pairing.as_deref(), None, 1).await;
    show_both(&mut session).await;
    let (first_id, peer) = (session.session_id, session.peer);
    let active = |id| hub.borrow().host.controllers.iter().any(|c| c.session_id == id);
    assert!(active(first_id), "first session missing on host");
    first.conn.close(0u32.into(), b"fixture reconnect");
    drop((session, routing, router, first, pairing));
    let mut status = hub.subscribe();
    timeout(STAGE, status.wait_for(|s| {
        matches!(s.host.server, ServerState::Connected) && s.host.code == Some(code)
            && !s.host.controllers.iter().any(|c| c.session_id == first_id)
    }))
    .await
    .expect("first session did not disconnect")
    .unwrap_or_else(|_| panic!("host status closed"));

    let mut second = signal().await;
    let (router, _routing) = Router::start(&second.conn);
    let (mut session, _) =
        link::open(&mut second, &router, &me, code, None, Some((peer, resume)), 2).await;
    assert!(session.peer == peer, "resumed host identity differs");
    assert!(session.session_id != first_id, "session ID was reused");
    show_both(&mut session).await;
    assert!(active(session.session_id), "resumed session missing on host");
    let wev_log = || fs::read_to_string(WEV_LOG).expect("read fixture wev log");
    assert!(!wev_log().contains("wl_pointer] button:"), "unexpected input before click");
    let (x, y) = isolation::check();
    assert_eq!((x, y), coordinates);
    timeout(STAGE, send(&mut session, &ControllerMsg::Input {
        t: crate::host::clock::us(Instant::now()),
        events: vec![
            InputEvent::MouseMove { x, y, stream: 1 },
            InputEvent::MouseButton { button: MouseButton::Left, down: true },
            InputEvent::MouseButton { button: MouseButton::Left, down: false },
        ],
    }))
    .await.expect("click send timed out");
    timeout(STAGE, async {
        loop {
            assert!(active(session.session_id), "session ended before click was observed");
            let log = wev_log();
            sleep(Duration::from_millis(50)).await;
            if !releases_logged(&log) || log != wev_log() { continue; }
            let verified = Command::new("python3")
                .args(["-B", concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/verify-wlr-reconnect.py")])
                .stdin(fs::File::open(WEV_LOG).expect("open fixture wev log"))
                .stdout(Stdio::null()).stderr(Stdio::null())
                .kill_on_drop(true).status().await.expect("start wev verifier");
            assert!(active(session.session_id), "session ended during wev verification");
            if log != wev_log() { continue; }
            assert!(verified.success(), "wev click verification failed");
            break;
        }
    })
    .await.expect("wev verification timed out");
    let resumed_id = session.session_id;
    korean::verify_if_enabled(&mut session, coordinates, || active(resumed_id)).await;
    host.send(crate::host::HostCmd::KickAll);
    timeout(STAGE, async {
        loop {
            if let FromHost::Control(HostMsg::Bye(reason)) = receive(&mut session).await {
                assert!(reason == ByeReason::Kicked, "unexpected final bye");
                break;
            }
        }
    })
    .await
    .expect("final bye timed out");
}

fn releases_logged(log: &str) -> bool {
    let mut observers = std::collections::HashMap::new();
    for (id, event) in log.lines().filter_map(|line| line.split_once("wl_pointer]")) {
        let released = observers.entry(id.trim()).or_insert(false);
        *released |= event.trim_start().starts_with("button: serial: ")
            && event.ends_with("button: 272 (left), state: 0 (released)");
    }
    log.ends_with('\n') && !observers.is_empty() && observers.values().all(|&done| done)
}

fn display_ids(displays: &[DisplayInfo]) -> [u8; 2] {
    assert_eq!(displays.len(), 2);
    [("HEADLESS-1", (0, 0, 1280, 720)), ("HEADLESS-2", (1280, 0, 540, 960))]
        .map(|(name, rect)| {
            let d = displays.iter().find(|d| d.name == name).expect("missing fixture output");
            assert_eq!((d.x, d.y, d.width, d.height), rect);
            d.index
        })
}

async fn receive(session: &mut Established) -> FromHost {
    session.receiver.recv().await.unwrap_or_else(|_| panic!("fixture session closed"))
}

async fn send(session: &mut Established, msg: &ControllerMsg) {
    let mut frame = rete_proto::framing::encode_with_spare(msg, SEAL_OVERHEAD);
    let (stream, sealer) = &mut session.control;
    assert!(sealer.seal_frame(&mut frame).is_ok(), "fixture seal failed");
    assert!(stream.write_all(&frame).await.is_ok(), "fixture send failed");
}

async fn show_both(session: &mut Established) {
    timeout(STAGE, async {
        let (mut hello, mut mapped) = (false, false);
        let mut requested: Option<[u8; 2]> = None;
        let mut keys = [false; 2];
        let mut last_frame = [0; 2];
        while !keys.iter().all(|key| *key) {
            match receive(session).await {
                FromHost::Control(HostMsg::Hello(h)) => {
                    assert!(!hello && h.max_streams() >= 2, "invalid fixture Hello");
                    if !h.displays.is_empty() {
                        display_ids(&h.displays);
                    }
                    hello = true;
                }
                FromHost::Control(HostMsg::Displays { displays, shown, .. }) => {
                    let ids = display_ids(&displays);
                    assert!(hello && ids[0] != ids[1], "invalid fixture displays");
                    if let Some(wanted) = requested {
                        assert_eq!(ids, wanted);
                        assert_eq!(shown.as_slice(), wanted.as_slice());
                        if !mapped {
                            mapped = true;
                            for (stream, after) in last_frame.into_iter().enumerate() {
                                send(session, &ControllerMsg::RequestKeyframe { after, stream: stream as u8 }).await;
                            }
                        }
                    } else {
                        requested = Some(ids);
                        send(session, &ControllerMsg::View {
                            streams: ids.map(StreamView::display).to_vec(),
                        }).await;
                    }
                }
                FromHost::Video { stream, packet, arrived, .. } => {
                    let v = VideoHeader::decode(&packet).expect("fixture video header");
                    assert_eq!(v.stream, stream);
                    let lane = usize::from(stream);
                    assert!(lane < keys.len(), "unexpected fixture stream");
                    last_frame[lane] = v.seq;
                    session.datagrams.send(&ControllerDatagram::Ack { seq: v.seq, arrived, stream });
                    let correct_orientation = (v.width > v.height && lane == 0)
                        || (v.width < v.height && lane == 1);
                    keys[lane] |= mapped && v.key && correct_orientation;
                }
                FromHost::VideoEvent(stream, Video::Keyframe { after }) => {
                    send(session, &ControllerMsg::RequestKeyframe { after, stream }).await;
                }
                FromHost::Control(HostMsg::Bye(_)) => panic!("fixture session ended during view"),
                _ => {}
            }
        }
    })
    .await.expect("two-stream view timed out");
}
