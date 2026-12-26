//! Minimal host session module for the `profile-agent` build.
//!
//! The agent seed has no desktop session module (capture/audio/input/mic are
//! all excluded), so the full `host/session.rs` platform implementation is not
//! compiled. One agent session runs the shared `airhand_link::host::serve`
//! handshake loop: terminal sessions use the compiled `terminal::TerminalSession`
//! platform, and other admitted modes get the inert [`AgentSession`] platform
//! (no capture, empty display list).

use std::net::IpAddr;
use std::sync::Arc;

use airhand_link::host::{
    Acks, Admitted, Either, Incoming, Outbox, Platform, Request, Start, serve,
};
use airhand_proto::handshake::SessionMode;
use airhand_proto::session::{ByeReason, DeviceActionStatus, HostHello, HostMsg};
use anyhow::Result;
use tracing::info;

use super::gate::DesktopGate;
use crate::config;

/// Platform reported in a host Hello message.
#[cfg(windows)]
pub(crate) const PLATFORM: airhand_proto::session::Platform =
    airhand_proto::session::Platform::Windows;
/// Platform reported in a host Hello message.
#[cfg(target_os = "macos")]
pub(crate) const PLATFORM: airhand_proto::session::Platform = airhand_proto::session::Platform::Mac;
/// Platform reported in a host Hello message.
#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) const PLATFORM: airhand_proto::session::Platform =
    airhand_proto::session::Platform::Linux;

/// Video queue depth (no capture pipeline exists in the agent seed).
const VIDEO_QUEUE: usize = 2;
/// Audio queue depth mirroring the full host's audio queue; no audio frames are
/// produced in the agent seed.
const AUDIO_QUEUE: usize = 16;

#[cfg(not(feature = "test-no-terminal"))]
type SessionPlatform = Either<AgentSession, super::terminal::TerminalSession>;
#[cfg(feature = "test-no-terminal")]
type SessionPlatform = Either<AgentSession, AgentSession>;

/// Run one incoming agent session through the shared host session loop.
pub(crate) async fn run(inc: Incoming, gate: Arc<DesktopGate>) -> Result<()> {
    let session_id = inc.session_id;
    let ip = inc.peer.ip;
    serve(
        inc,
        &*gate,
        VIDEO_QUEUE,
        AUDIO_QUEUE,
        |admitted, _action| {
            gate.admitted(session_id, ip, admitted);
            std::future::ready(DeviceActionStatus::Unavailable)
        },
        |admitted, senders| -> SessionPlatform {
            let identity = (gate.clone(), ip, admitted.clone());
            #[cfg(not(feature = "test-no-terminal"))]
            if admitted.mode == SessionMode::Terminal {
                return Either::Right(super::terminal::TerminalSession::new(
                    session_id,
                    senders.out,
                    identity,
                ));
            }
            Either::Left(AgentSession::new(session_id, senders.out, identity))
        },
    )
    .await
}

/// No video stream is produced by the inert agent session platform.
struct NoVideo;

impl Acks for NoVideo {
    fn ack(&self, _stream: u8, _seq: u32, _arrived: u64) {}
}

/// Inert platform for non-terminal agent sessions: handshake and Hello only,
/// with no display capture, audio, mic, or input injection.
struct AgentSession {
    session_id: u64,
    out: Outbox,
    /// Published to the host status only after the controller confirms.
    identity: Option<(Arc<DesktopGate>, IpAddr, Admitted)>,
}

impl AgentSession {
    fn new(session_id: u64, out: Outbox, identity: (Arc<DesktopGate>, IpAddr, Admitted)) -> Self {
        Self {
            session_id,
            out,
            identity: Some(identity),
        }
    }
}

impl Platform for AgentSession {
    type Event = ();

    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(NoVideo)
    }

    fn confirmed(&mut self) {
        if let Some((gate, ip, admitted)) = self.identity.take() {
            gate.admitted(self.session_id, ip, &admitted);
        }
    }

    async fn start(&mut self, _start: Start) -> Result<()> {
        let (hostname, os) = crate::sysinfo::host_identity();
        info!(session_id = self.session_id, "agent session starting");
        self.out.send(&HostMsg::Hello(HostHello {
            hostname,
            os,
            version: config::VERSION.to_string(),
            displays: Vec::new(),
            current_display: 0,
            codecs: Vec::new(),
            platform: PLATFORM,
            touch: false,
            actions: Vec::new(),
            shown: Vec::new(),
            streams: 0,
        }))?;
        Ok(())
    }

    async fn request(&mut self, _req: Request) -> Result<()> {
        Ok(())
    }

    async fn next_event(&mut self) {
        std::future::pending::<()>().await
    }

    async fn event(&mut self, _event: ()) -> Result<Option<ByeReason>> {
        Ok(None)
    }

    async fn stop(self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use airhand_link::host::Admission;
    use airhand_link::host::queue;
    use airhand_proto::framing;

    #[test]
    fn agent_platform_matches_build_target() {
        #[cfg(windows)]
        assert_eq!(PLATFORM, airhand_proto::session::Platform::Windows);
        #[cfg(target_os = "macos")]
        assert_eq!(PLATFORM, airhand_proto::session::Platform::Mac);
        #[cfg(not(any(windows, target_os = "macos")))]
        assert_eq!(PLATFORM, airhand_proto::session::Platform::Linux);
    }

    #[tokio::test]
    async fn inert_agent_session_announces_an_empty_hello() {
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub);
        let admitted = Admitted {
            key: [0; 32],
            name: "test".into(),
            os: "test".into(),
            safety: String::new(),
            admission: Admission::Known,
            settings: Default::default(),
            audio: false,
            view: Vec::new(),
            privacy: false,
            mode: SessionMode::Desktop,
            extension_position: None,
        };
        let (out, mut control, _bulk) = queue::channel();
        let mut session =
            AgentSession::new(42, out, (gate, "127.0.0.1".parse().unwrap(), admitted));
        session
            .start(Start {
                settings: Default::default(),
                audio: false,
                view: Vec::new(),
                privacy: false,
            })
            .await
            .unwrap();
        let bytes = control.try_recv().expect("Hello queued");
        let message: HostMsg = framing::decode_known(&bytes[framing::PREFIX..]).unwrap();
        let HostMsg::Hello(hello) = message else {
            panic!("expected Hello, got {message:?}");
        };
        assert_eq!(hello.platform, PLATFORM);
        assert_eq!(hello.version, config::VERSION);
        assert!(hello.displays.is_empty());
        assert!(hello.codecs.is_empty());
        assert!(hello.shown.is_empty());
        assert_eq!(hello.streams, 0);
    }
}
