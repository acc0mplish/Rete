//! M0-22 golden-bytes spike: feeds SESSION 2 bytes to the unmodified SESSION 1 decoders and
//! pins what they do. Only the sender side is synthetic; `respond` and `Initiator::finish` are
//! the shipped code. Results: docs/prd/M0-22-result.md.

use super::*;
use crate::host::pairing::{MAX_FAILURES, Pairing, PairingState, PairingStore};
use airhand_proto::minicbor::Encoder;

const NEW: u16 = 2;
const CODE: &str = "482913";
/// One advertised module: [[extension_id, wire_min, wire_max, roles, actions_host, actions_controller]]
const CAPS: &[u8] = &[0x81, 0x86, 1, 1, 1, 2, 0, 0];

struct Store;
impl PairingStore for Store {
    fn changed(&self, _: &PairingState) {}
}

/// The real pairing budget behind a gate that offers no optional session kinds.
struct Host {
    me: Identity,
    pairing: Pairing,
    deployed_old_pairing: bool,
}

impl Host {
    fn new() -> Self {
        let saved = PairingState {
            code: CODE.into(),
            ..Default::default()
        };
        Self {
            me: Identity::generate(),
            pairing: Pairing::new(Some(saved), Store),
            deployed_old_pairing: false,
        }
    }

    /// Emulates a deployed pre-M0-14 host whose pairing attempt was dropped
    /// without release on a version mismatch.
    fn deployed_old() -> Self {
        let mut host = Self::new();
        host.deployed_old_pairing = true;
        host
    }

    fn knowing(me: &Identity) -> Self {
        let host = Self::new();
        let attempt = host.pairing.begin().unwrap();
        assert!(attempt.complete(*me.public(), "ctl"));
        host
    }

    fn params(&self) -> ResponderParams<'_> {
        ResponderParams {
            code: 123_456,
            gate: self,
        }
    }
}

impl Gate for Host {
    fn identity(&self) -> Identity {
        self.me.clone()
    }
    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        let inner = self.pairing.begin()?;
        if self.deployed_old_pairing {
            Some(Box::new(OldPairingAttempt(inner)))
        } else {
            Some(inner)
        }
    }
    fn is_known(&self, key: &PublicKey) -> bool {
        self.pairing.is_known(key)
    }
    fn session_policy(&self) -> SessionPolicy {
        SessionPolicy::legacy()
    }
}

/// Pairing attempt wrapper that keeps the deployed old host behavior (no
/// release on incompatible generations, so dropping it spends the budget).
struct OldPairingAttempt<'a>(Box<dyn PairingAttempt + 'a>);

impl PairingAttempt for OldPairingAttempt<'_> {
    fn code(&self) -> &str {
        self.0.code()
    }
    fn complete(self: Box<Self>, key: PublicKey, name: &str) -> bool {
        self.0.complete(key, name)
    }
    fn cancel(self: Box<Self>) {
        // Dropping the inner attempt without completing it charges a failure.
    }
}

#[derive(Clone, Copy)]
enum Mode {
    Desktop,
    ModuleStandalone,
}

/// Separate SESSION 1 decoder fixture for the M0-22 frozen expectations.
/// Production `SessionMode`/`Refusal` gained the SESSION 2 variants in M0-05;
/// this fixture keeps the pre-M0-05 decode behavior (mode 6 rejected, refusal 5
/// read as Unknown(5)) without changing the production enums' meaning.
mod old_session1_decoder {
    use airhand_proto::minicbor::{Decode, Decoder};

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum OldSessionMode {
        Desktop,
        Terminal,
        Application,
        ViewOnly,
        Extension(u32, u32),
        DeviceAction(u32),
    }

    impl<'b, C> Decode<'b, C> for OldSessionMode {
        fn decode(
            d: &mut Decoder<'b>,
            _: &mut C,
        ) -> Result<Self, airhand_proto::minicbor::decode::Error> {
            if d.datatype()? == airhand_proto::minicbor::data::Type::Bool {
                return Ok(if d.bool()? {
                    Self::Terminal
                } else {
                    Self::Desktop
                });
            }
            if d.datatype()? == airhand_proto::minicbor::data::Type::Array {
                return match (d.array()?, d.u8()?) {
                    (Some(3), 4) => Ok(Self::Extension(d.u32()?, d.u32()?)),
                    (Some(2), 5) => Ok(Self::DeviceAction(d.u32()?)),
                    _ => Err(airhand_proto::minicbor::decode::Error::message(
                        "unknown session mode",
                    )),
                };
            }
            match d.u8()? {
                2 => Ok(Self::Application),
                3 => Ok(Self::ViewOnly),
                _ => Err(airhand_proto::minicbor::decode::Error::message(
                    "unknown session mode",
                )),
            }
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum OldRefusal {
        Incompatible,
        PairingRequired,
        TerminalUnavailable,
        ApplicationUnavailable,
        ExtensionUnavailable,
        Unknown(u32),
    }

    impl OldRefusal {
        pub const fn from_code(n: u32) -> Self {
            match n {
                0 => Self::Incompatible,
                1 => Self::PairingRequired,
                2 => Self::TerminalUnavailable,
                3 => Self::ApplicationUnavailable,
                4 => Self::ExtensionUnavailable,
                n => Self::Unknown(n),
            }
        }
    }

    impl<'b, C> Decode<'b, C> for OldRefusal {
        fn decode(
            d: &mut Decoder<'b>,
            _: &mut C,
        ) -> Result<Self, airhand_proto::minicbor::decode::Error> {
            Ok(Self::from_code(d.u32()?))
        }
    }

    /// Decode the `mode` field of a 12-element SESSION 2 ControllerIntro.
    pub fn decode_intro_mode(wire: &[u8]) -> Result<OldSessionMode, String> {
        let mut d = Decoder::new(wire);
        if d.array().map_err(|e| e.to_string())? != Some(12) {
            return Err("ControllerIntro must be a 12-element array".to_owned());
        }
        for _ in 0..7 {
            d.skip().map_err(|e| e.to_string())?;
        }
        OldSessionMode::decode(&mut d, &mut ()).map_err(|e| e.to_string())
    }

    /// Decode the refusal field of a 4-element SESSION 2 HostVerdict.
    pub fn decode_verdict_refusal(wire: &[u8]) -> OldRefusal {
        let mut d = Decoder::new(wire);
        assert_eq!(d.array().unwrap(), Some(4));
        assert_eq!(d.u16().unwrap(), 1);
        OldRefusal::decode(&mut d, &mut ()).unwrap()
    }
}

/// SESSION 2 ControllerIntro: always 12 elements, `privacy` and `mode` always written,
/// absent append fields are null.
fn intro_wire(version: u16, mode: Mode, range: bool, caps: Option<&[u8]>) -> Vec<u8> {
    let mut out = Vec::new();
    let mut e = Encoder::new(&mut out);
    e.array(12).unwrap().u16(version).unwrap();
    e.str("ctl").unwrap().str("test").unwrap();
    e.encode(QualitySettings::default()).unwrap();
    e.bool(true).unwrap(); // audio
    e.array(0).unwrap(); // view
    e.bool(false).unwrap(); // privacy
    match mode {
        Mode::Desktop => e.bool(false).unwrap(),
        Mode::ModuleStandalone => e.u8(6).unwrap(),
    };
    e.null().unwrap().null().unwrap(); // route, extension_position
    if range {
        e.array(2).unwrap().u16(2).unwrap().u16(3).unwrap();
    } else {
        e.null().unwrap();
    }
    match caps {
        Some(c) => e.bytes(c).unwrap(),
        None => e.null().unwrap(),
    };
    out
}

/// SESSION 2 HostVerdict: always 4 elements.
fn verdict_wire(version: u16, refused: Option<u8>, selected: bool, caps: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut e = Encoder::new(&mut out);
    e.array(4).unwrap().u16(version).unwrap();
    match refused {
        Some(r) => e.u8(r).unwrap(),
        None => e.null().unwrap(),
    };
    if selected {
        e.u16(2).unwrap();
    } else {
        e.null().unwrap();
    }
    if caps {
        e.bytes(CAPS).unwrap();
    } else {
        e.null().unwrap();
    }
    out
}

/// `initiate` with raw intro bytes using the legacy SESSION 1 controller policy.
fn initiate_raw(
    me: &Identity,
    host: &Host,
    pattern: Pattern,
    intro: Vec<u8>,
) -> (Initiator, Vec<u8>) {
    let placeholder = controller_intro("", "", QualitySettings::default(), false, vec![], false);
    let (mut initiator, mut first) = initiate_with_policy(
        InitiatorParams {
            code: 123_456,
            me,
            host_key: (pattern == Pattern::Known).then(|| *host.me.public()),
            pairing: (pattern == Pattern::Pairing).then_some(CODE),
            intro: &placeholder,
        },
        SessionPolicy::legacy(),
        None,
    )
    .unwrap();
    if pattern == Pattern::Known {
        // IK carries the intro in message 1, so build that message again around the raw bytes.
        let mut init = HandshakeInit {
            pattern,
            pake: None,
            noise: Vec::new(),
        };
        let mut hs = snow::Builder::new(noise(pattern).unwrap())
            .local_private_key(me.private())
            .unwrap()
            .prologue(&handshake::prologue(&init))
            .unwrap()
            .remote_public_key(host.me.public())
            .unwrap()
            .build_initiator()
            .unwrap();
        let mut msg = noise_buf();
        let n = hs.write_message(&intro, &mut msg).unwrap();
        msg.truncate(n);
        init.noise = msg;
        first = framing::to_vec(&init);
        initiator.hs = hs;
    }
    initiator.intro = intro;
    (initiator, first)
}

/// New controller bytes against the shipped host. Returns (controller error, host result).
async fn to_old_host(
    host: &Host,
    me: &Identity,
    pattern: Pattern,
    intro: Vec<u8>,
) -> (Result<()>, Result<ControllerIntro>) {
    // The synthetic controller uses the legacy policy so the verdict is
    // decoded far enough to pin the host's refusal.
    let (initiator, first) = initiate_raw(me, host, pattern, intro);
    let (c, h) = tokio::io::duplex(1 << 20);
    let controller = async move {
        let (mut r, mut w) = tokio::io::split(c);
        initiator.finish(&mut r, &mut w).await.map(drop)
    };
    let responder = async move {
        let (mut r, mut w) = tokio::io::split(h);
        let (got, _) = respond(&first, &mut w, async { Ok(&mut r) }, host.params()).await?;
        // Stay connected until the confirmation arrives, as a real session does.
        read_frame(&mut r, MAX_MSG, &mut Vec::new()).await?;
        Ok(got.intro)
    };
    tokio::join!(controller, responder)
}

/// The shipped controller against a host that seals `verdict` as is (IK).
async fn to_old_controller(verdict: &[u8]) -> Result<()> {
    let (me, host) = (Identity::generate(), Host::new());
    let intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        true,
        vec![],
        false,
    );
    let (initiator, first) = initiate_with_policy(
        InitiatorParams {
            code: 123_456,
            me: &me,
            host_key: Some(*host.me.public()),
            pairing: None,
            intro: &intro,
        },
        SessionPolicy::legacy(),
        None,
    )
    .unwrap();
    let init: HandshakeInit = framing::decode_known(&first).unwrap();
    let mut hs = snow::Builder::new(noise(Pattern::Known).unwrap())
        .local_private_key(host.me.private())
        .unwrap()
        .prologue(&handshake::prologue(&init))
        .unwrap()
        .build_responder()
        .unwrap();
    hs.read_message(&init.noise, &mut noise_buf()).unwrap();
    let mut msg = noise_buf();
    let n = hs.write_message(&[], &mut msg).unwrap();
    msg.truncate(n);
    let (_, LaneKeys { mut sealer, .. }) = KeyMaterial::new(Role::Host, &mut hs).unwrap().split();
    let reply = HandshakeReply {
        noise: Some(msg),
        verdict: Some(sealer.seal(verdict).unwrap()),
        ..Default::default()
    };
    let (c, mut h) = tokio::io::duplex(1 << 20);
    send_step(&mut h, &reply).await.unwrap();
    let (mut r, mut w) = tokio::io::split(c);
    initiator.finish(&mut r, &mut w).await.map(drop)
}

fn problem(r: Result<()>) -> Problem {
    Problem::from_error(r.expect_err("expected a failure"), Problem::failed)
}

/// Deployed pre-M0-14 controller ordering: the verdict scalar was compared
/// before any refusal reason was read.
fn deployed_controller_version_problem(verdict_version: u16, ours: u16) -> Option<Problem> {
    (verdict_version != ours).then_some(Problem::PeerIncompatible {
        peer: verdict_version,
        ours,
    })
}

/// Pre-M0-14 controller display mapping pinned for already shipped binaries.
fn old_controller_problem(e: HandshakeError, pattern: Pattern) -> Problem {
    match e {
        HandshakeError::UnknownKey if pattern == Pattern::Known => Problem::HostKeyChanged,
        HandshakeError::PairingFailed => Problem::PairingFailed,
        HandshakeError::PairingUnavailable => Problem::PairingUnavailable,
        e => Problem::failed(format!("end-to-end handshake failed: {e:?}")),
    }
}

const PATTERNS: [Pattern; 3] = [Pattern::Known, Pattern::First, Pattern::Pairing];
/// Every presence combination of the two append fields, the all-null one included.
const FIELDS: [(bool, bool); 4] = [(true, false), (false, true), (true, true), (false, false)];

/// Judgement 1, encoding conditions.
#[test]
fn session_2_bytes_are_pinned() {
    let settings = "85181e190fa0190438f500";
    for ((range, caps), tail) in FIELDS.into_iter().zip([
        "820203f6",
        "f6488186010101020000",
        "820203488186010101020000",
        "f6f6",
    ]) {
        assert_eq!(
            hex_of(&intro_wire(NEW, Mode::Desktop, range, caps.then_some(CAPS))),
            format!("8c026363746c6474657374{settings}f580f4f4f6f6{tail}").replace(' ', ""),
        );
    }
    for ((selected, caps), tail) in FIELDS.into_iter().zip([
        "02f6",
        "f6488186010101020000",
        "02488186010101020000",
        "f6f6",
    ]) {
        assert_eq!(
            hex_of(&verdict_wire(NEW, None, selected, caps)),
            format!("8402f6{tail}")
        );
        assert_eq!(
            hex_of(&verdict_wire(NEW, Some(0), selected, caps)),
            format!("840200{tail}")
        );
    }
}

fn hex_of(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}

/// Judgement 1, intro direction: the old host answers with `Refusal::Incompatible`.
#[tokio::test]
async fn old_host_refuses_an_extended_intro_as_incompatible() {
    let me = Identity::generate();
    let big = vec![0x5a; 4096];
    for pattern in PATTERNS {
        for (range, caps) in FIELDS {
            for caps in [caps.then_some(CAPS), caps.then_some(&big[..])] {
                let host = Host::knowing(&me);
                let wire = intro_wire(NEW, Mode::Desktop, range, caps);
                let (c, h) = to_old_host(&host, &me, pattern, wire).await;
                assert_eq!(
                    h.unwrap_err().to_string(),
                    "refused the controller: Incompatible"
                );
                assert_eq!(problem(c), Problem::PeerIncompatible { peer: 1, ours: 1 });
            }
        }
    }
}

/// Control for judgement 1: with version 1 the same bytes are admitted, so the refusal above
/// comes from the version and not from a decoding accident.
#[tokio::test]
async fn old_host_reads_the_old_fields_of_an_extended_intro() {
    let me = Identity::generate();
    let base = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        true,
        vec![],
        false,
    );
    for pattern in PATTERNS {
        for (range, caps) in FIELDS {
            let host = Host::knowing(&me);
            let wire = intro_wire(1, Mode::Desktop, range, caps.then_some(CAPS));
            let (c, h) = to_old_host(&host, &me, pattern, wire).await;
            c.unwrap();
            let mut expected = base.clone();
            // The control bytes carry version 1; older hosts admit the scalar
            // and M0-23 decodes appended fields when they are present.
            expected.version = 1;
            expected.session_range = range.then_some([2, 3]);
            expected.capabilities = caps.then_some(CAPS.to_vec());
            assert_eq!(h.unwrap(), expected);
        }
    }
}

/// Judgement 1, verdict direction: the old controller ends with `PeerIncompatible`.
#[tokio::test]
async fn old_controller_reports_an_extended_verdict_as_incompatible() {
    for refused in [None, Some(0)] {
        for (selected, caps) in FIELDS {
            let r = to_old_controller(&verdict_wire(NEW, refused, selected, caps)).await;
            assert_eq!(problem(r), Problem::PeerIncompatible { peer: 2, ours: 1 });
        }
    }
    // Control: the same bytes with version 1 are accepted.
    for (selected, caps) in FIELDS {
        to_old_controller(&verdict_wire(1, None, selected, caps))
            .await
            .unwrap();
    }
}

/// Judgement 2: mode 6 gets a plaintext Malformed, then the host ends without a verdict,
/// and the next ordinary session is unaffected. The pre-M0-05 decoder behavior is pinned
/// by `old_session1_decoder`; M0-05 added `SessionMode::ModuleStandalone` to production.
#[tokio::test]
async fn old_host_answers_mode_6_with_malformed() {
    let me = Identity::generate();
    for pattern in PATTERNS {
        for (range, caps) in FIELDS {
            let wire = intro_wire(NEW, Mode::ModuleStandalone, range, caps.then_some(CAPS));
            let err = old_session1_decoder::decode_intro_mode(&wire)
                .expect_err("old decoder must reject mode 6");
            assert!(err.contains("unknown session mode"), "{err}");
            // Deployed old controllers displayed a general failure; the new
            // controller maps the G3 exception to incompatibility.
            assert_eq!(
                old_controller_problem(HandshakeError::Malformed, pattern),
                Problem::failed("end-to-end handshake failed: Malformed")
            );
            assert_eq!(
                handshake_problem(HandshakeError::Malformed, pattern),
                Problem::PeerIncompatible {
                    peer: 1,
                    ours: SESSION_VERSION
                }
            );
            assert!(handshake_problem(HandshakeError::Malformed, pattern).is_final());
            let host = Host::knowing(&me);
            let wire = intro_wire(1, Mode::Desktop, false, None);
            let (c, h) = to_old_host(&host, &me, Pattern::Known, wire).await;
            assert!(c.is_ok() && h.is_ok());
        }
    }

    // The raw reply contract of the old host: error only, no noise/verdict.
    let reply = HandshakeReply {
        error: Some(HandshakeError::Malformed),
        ..Default::default()
    };
    let raw = framing::to_vec(&reply);
    let decoded: HandshakeReply = framing::decode_known(&raw).unwrap();
    assert_eq!(decoded.error, Some(HandshakeError::Malformed));
    assert!(decoded.noise.is_none() && decoded.verdict.is_none());
}

/// Judgement 2, display synthesis: the new controller maps the old host's
/// plaintext `HandshakeReply{error: Malformed}` to a final Incompatible problem.
#[tokio::test]
async fn new_controller_displays_plaintext_malformed_as_incompatible() {
    let (me, host) = (Identity::generate(), Host::new());
    let intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        true,
        vec![],
        false,
    );
    let (initiator, _) = initiate(InitiatorParams {
        code: 123_456,
        me: &me,
        host_key: Some(*host.me.public()),
        pairing: None,
        intro: &intro,
    })
    .unwrap();
    let (c, mut h) = tokio::io::duplex(1 << 20);
    send_step(
        &mut h,
        &HandshakeReply {
            error: Some(HandshakeError::Malformed),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let (mut r, mut w) = tokio::io::split(c);
    let result = initiator.finish(&mut r, &mut w).await.map(drop);
    let error = problem(result);
    assert_eq!(
        error,
        Problem::PeerIncompatible {
            peer: 1,
            ours: SESSION_VERSION
        }
    );
    assert!(error.is_final());
}

/// Judgement 3: refusal 5 arrives as `Unknown(5)` in the separate SESSION 1 fixture.
#[tokio::test]
async fn old_controller_reads_refusal_5_as_unknown() {
    let wire = verdict_wire(1, Some(5), false, false);
    let refused = old_session1_decoder::decode_verdict_refusal(&wire);
    assert_eq!(refused, old_session1_decoder::OldRefusal::Unknown(5));
    assert_eq!(
        format!("the host refused the connection ({refused:?})"),
        "the host refused the connection (Unknown(5))"
    );
    // A deployed SESSION 1 controller checks the verdict scalar before reading
    // the refusal reason.
    assert_eq!(
        deployed_controller_version_problem(NEW, 1),
        Some(Problem::PeerIncompatible { peer: 2, ours: 1 })
    );
    // The new controller preserves a non-incompatibility refusal reason it knows.
    let r = to_old_controller(&verdict_wire(NEW, Some(5), false, false)).await;
    assert_eq!(
        problem(r),
        Problem::failed("the host refused the connection (ModuleStandaloneUnavailable)")
    );
}

/// M0-05 production decoder behavior is tracked separately from the M0-22 fixture.
#[tokio::test]
async fn current_decoder_reads_mode_6_and_refusal_5() {
    let wire = intro_wire(NEW, Mode::ModuleStandalone, true, Some(CAPS));
    let mut d = airhand_proto::minicbor::Decoder::new(&wire);
    assert_eq!(d.array().unwrap(), Some(12));
    for _ in 0..7 {
        d.skip().unwrap();
    }
    let mode: airhand_proto::handshake::SessionMode =
        airhand_proto::minicbor::Decode::decode(&mut d, &mut ()).unwrap();
    assert_eq!(
        mode,
        airhand_proto::handshake::SessionMode::ModuleStandalone
    );

    let wire = verdict_wire(1, Some(5), false, false);
    let verdict: HostVerdict = framing::decode_known(&wire).unwrap();
    assert_eq!(verdict.refused, Some(Refusal::ModuleStandaloneUnavailable));
    let r = to_old_controller(&wire).await;
    assert_eq!(
        problem(r),
        Problem::failed("the host refused the connection (ModuleStandaloneUnavailable)")
    );
}

/// Side finding: a version mismatch spends the old host's pairing budget even though the code
/// is right, so MAX_FAILURES tries by an updated controller pause pairing on that host.
#[tokio::test]
async fn version_mismatch_with_the_right_code_locks_old_host_pairing() {
    for mode in [Mode::Desktop, Mode::ModuleStandalone] {
        let (me, host) = (Identity::generate(), Host::deployed_old());
        for _ in 0..MAX_FAILURES {
            assert!(!host.pairing.state().locked);
            let wire = intro_wire(NEW, mode, true, Some(CAPS));
            let (c, h) = to_old_host(&host, &me, Pattern::Pairing, wire).await;
            assert!(c.is_err() && h.is_err());
        }
        assert!(host.pairing.state().locked);
        assert!(!host.pairing.is_known(me.public()));
        // Even a matching SESSION 1 controller can no longer pair.
        let wire = intro_wire(1, Mode::Desktop, false, None);
        let (c, _) = to_old_host(&host, &me, Pattern::Pairing, wire).await;
        assert_eq!(problem(c), Problem::PairingUnavailable);
    }
}
