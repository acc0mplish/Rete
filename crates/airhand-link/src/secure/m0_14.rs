//! M0-14: SESSION generation negotiation contract tests over the real
//! handshake (secure.rs). The pure 13-cell decision table lives in
//! `crates/airhand-proto/tests/negotiation.rs`; this module pins the wire,
//! pairing storage and controller audit behavior.

use super::*;
use crate::host::pairing::{MAX_FAILURES, Pairing, PairingState, PairingStore};
use airhand_proto::negotiation::{
    SessionAuditEvent, SessionPolicy, controller_accept, host_select,
};
use airhand_proto::session::QualitySettings;
use std::sync::Mutex;

const CODE: &str = "482913";
const PAIR_CODE: u32 = 123_456;

struct Store;
impl PairingStore for Store {
    fn changed(&self, _: &PairingState) {}
}

struct MatrixGate {
    me: Identity,
    pairing: Pairing,
    policy: SessionPolicy,
    known_all: bool,
}

impl MatrixGate {
    fn new(policy: SessionPolicy) -> Self {
        let saved = PairingState {
            code: CODE.into(),
            ..Default::default()
        };
        Self {
            me: Identity::generate(),
            pairing: Pairing::new(Some(saved), Store),
            policy,
            known_all: true,
        }
    }

    fn pairing() -> Self {
        Self {
            known_all: false,
            ..Self::new(ranged(2, 2, 2))
        }
    }

    fn params(&self) -> ResponderParams<'_> {
        ResponderParams {
            code: PAIR_CODE,
            gate: self,
        }
    }
}

impl Gate for MatrixGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }
    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        self.pairing.begin()
    }
    fn is_known(&self, key: &PublicKey) -> bool {
        self.known_all || self.pairing.is_known(key)
    }
    fn session_policy(&self) -> SessionPolicy {
        self.policy
    }
}

fn ranged(min: u16, max: u16, floor: u16) -> SessionPolicy {
    SessionPolicy::new(min, max, floor, true)
}

fn scalar_only(version: u16) -> SessionPolicy {
    SessionPolicy::new(version, version, version, false)
}

fn legacy() -> SessionPolicy {
    SessionPolicy::legacy()
}

fn intro_for(policy: SessionPolicy) -> ControllerIntro {
    let mut intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        true,
        vec![],
        false,
    );
    intro.version = policy.scalar();
    intro.session_range = policy.range_wire();
    intro
}

type Pipe = (
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
);

fn pipes() -> (Pipe, Pipe) {
    let (a, b) = tokio::io::duplex(1 << 20);
    (tokio::io::split(a), tokio::io::split(b))
}

async fn run_with(
    gate: &MatrixGate,
    me: &Identity,
    ctrl_policy: SessionPolicy,
    intro: ControllerIntro,
    host_key: Option<PublicKey>,
    pairing: Option<&str>,
    audit: Option<Arc<dyn Fn(SessionAuditEvent) + Send + Sync>>,
) -> (Result<Initiated>, Result<Responded>) {
    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let (initiator, init) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me,
            host_key,
            pairing,
            intro: &intro,
        },
        ctrl_policy,
        audit,
    )
    .unwrap();
    let c = async move { initiator.finish(&mut cr, &mut cw).await };
    let h = async move {
        let (mut r, _) = respond(&init, &mut hw, async { Ok(&mut hr) }, gate.params()).await?;
        let mut buf = Vec::new();
        read_frame(&mut hr, 1 << 16, &mut buf).await?;
        r.opener.open(&mut buf)?;
        let _: Confirm = framing::decode_known(&buf)?;
        Ok(r)
    };
    tokio::join!(c, h)
}

async fn run_known(
    gate: &MatrixGate,
    me: &Identity,
    ctrl_policy: SessionPolicy,
    intro: ControllerIntro,
) -> (Result<Initiated>, Result<Responded>) {
    let key = Some(*gate.me.public());
    run_with(gate, me, ctrl_policy, intro, key, None, None).await
}

fn problem(r: Result<Initiated>) -> Problem {
    match r {
        Err(e) => Problem::from_error(e, Problem::failed),
        Ok(_) => panic!("expected a handshake failure"),
    }
}

fn host_error(r: Result<Responded>) -> String {
    match r {
        Err(e) => e.to_string(),
        Ok(_) => panic!("expected a host failure"),
    }
}

/// Finish a controller handshake against a synthetic host that seals an
/// arbitrary `HostVerdict` (Known pattern).
async fn finish_against_verdict(
    verdict: &HostVerdict,
    ctrl_policy: SessionPolicy,
    intro: ControllerIntro,
) -> Result<Initiated> {
    let (me, host) = (Identity::generate(), MatrixGate::new(ranged(2, 2, 2)));
    let (initiator, first) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me: &me,
            host_key: Some(*host.me.public()),
            pairing: None,
            intro: &intro,
        },
        ctrl_policy,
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
    let wire = framing::to_vec(verdict);
    let reply = HandshakeReply {
        noise: Some(msg),
        verdict: Some(sealer.seal(&wire).unwrap()),
        ..Default::default()
    };
    let (c, mut h) = tokio::io::duplex(1 << 20);
    send_step(&mut h, &reply).await.unwrap();
    let (mut r, mut w) = tokio::io::split(c);
    initiator.finish(&mut r, &mut w).await
}

async fn finish_against_reply(reply: HandshakeReply) -> Result<Initiated> {
    let (me, host) = (Identity::generate(), MatrixGate::new(ranged(2, 2, 2)));
    let intro = intro_for(ranged(2, 2, 2));
    let (initiator, _first) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me: &me,
            host_key: Some(*host.me.public()),
            pairing: None,
            intro: &intro,
        },
        ranged(2, 2, 2),
        None,
    )
    .unwrap();
    let (c, mut h) = tokio::io::duplex(1 << 20);
    send_step(&mut h, &reply).await.unwrap();
    let (mut r, mut w) = tokio::io::split(c);
    initiator.finish(&mut r, &mut w).await
}

async fn accepted_pair(
    host_policy: SessionPolicy,
    ctrl_policy: SessionPolicy,
) -> (Result<Initiated>, Result<Responded>) {
    let gate = MatrixGate::new(host_policy);
    let me = Identity::generate();
    let intro = intro_for(ctrl_policy);
    let key = Some(*gate.me.public());
    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let (initiator, init) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me: &me,
            host_key: key,
            pairing: None,
            intro: &intro,
        },
        ctrl_policy,
        None,
    )
    .unwrap();
    let c = async move { initiator.finish(&mut cr, &mut cw).await };
    let h = async move {
        let (mut r, _) = respond(&init, &mut hw, async { Ok(&mut hr) }, gate.params()).await?;
        let mut buf = Vec::new();
        read_frame(&mut hr, 1 << 16, &mut buf).await?;
        r.opener.open(&mut buf)?;
        let _: Confirm = framing::decode_known(&buf)?;
        Ok(r)
    };
    tokio::join!(c, h)
}

/// Cell 1: legacy controller vs new [2,2] host.
#[tokio::test]
async fn cell_01_legacy_controller_against_new_host() {
    let gate = MatrixGate::new(ranged(2, 2, 2));
    let me = Identity::generate();
    let (c, h) = run_known(&gate, &me, legacy(), intro_for(legacy())).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 1 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
}

/// Cell 2: new [2,2] controller vs old host.
#[tokio::test]
async fn cell_02_new_controller_against_legacy_host() {
    let gate = MatrixGate::new(legacy());
    let me = Identity::generate();
    let (c, h) = run_known(&gate, &me, ranged(2, 2, 2), intro_for(ranged(2, 2, 2))).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 1, ours: 2 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
}

/// Cell 3: new [2,3] vs new [2,2] selects 2.
#[tokio::test]
async fn cell_03_new_23_against_new_22_selects_two() {
    let (c, h) = accepted_pair(ranged(2, 2, 2), ranged(2, 3, 2)).await;
    let c = c.unwrap();
    let h = h.unwrap();
    assert_eq!(c.session_version, 2);
    assert_eq!(h.session_version, 2);
    assert_eq!(h.intro.session_range, Some([2, 3]));
}

/// Cell 4: new [2,3] controller vs range-less SESSION 2 host omits selected.
#[tokio::test]
async fn cell_04_new_23_against_range_less_session2_host() {
    let (c, h) = accepted_pair(scalar_only(2), ranged(2, 3, 2)).await;
    assert_eq!(c.unwrap().session_version, 2);
    assert_eq!(h.unwrap().session_version, 2);
}

/// Cell 5: reverse direction selected absence equivalence.
#[tokio::test]
async fn cell_05_reverse_direction_selected_absence() {
    let (c, h) = accepted_pair(ranged(2, 2, 2), scalar_only(2)).await;
    assert_eq!(c.unwrap().session_version, 2);
    assert_eq!(h.unwrap().session_version, 2);

    let (c, h) = accepted_pair(scalar_only(2), scalar_only(2)).await;
    assert_eq!(c.unwrap().session_version, 2);
    assert_eq!(h.unwrap().session_version, 2);
}

/// Cell 6: no intersection is incompatible and carries no advertisement.
#[tokio::test]
async fn cell_06_no_intersection_incompatible_without_advertisement() {
    let gate = MatrixGate::new(ranged(2, 2, 2));
    let me = Identity::generate();
    let (c, h) = run_known(&gate, &me, ranged(3, 4, 3), intro_for(ranged(3, 4, 3))).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 3 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
    // Refused verdicts ignore any appended advertisement and carry none.
    let mut refused = HostVerdict {
        version: 2,
        refused: Some(Refusal::Incompatible),
        selected_session_version: Some(2),
        capabilities: Some(vec![0x81, 0x86, 1, 1, 1, 2, 0, 0]),
    };
    refused
        .set_capability_advertisement(&Default::default())
        .unwrap();
    assert_eq!(refused.selected_session_version, Some(2));
    assert_eq!(refused.capabilities, None);
    assert_eq!(hex(&framing::to_vec(&refused)), "840200f6f6");
}

/// Cell 7: invalid range (min > max) is rejected.
#[tokio::test]
async fn cell_07_invalid_range_min_gt_max_is_rejected() {
    let gate = MatrixGate::new(ranged(2, 3, 2));
    let me = Identity::generate();
    let mut intro = intro_for(ranged(2, 3, 2));
    intro.session_range = Some([3, 2]);
    let (c, h) = run_known(&gate, &me, ranged(2, 3, 2), intro).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 2 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
}

/// Cell 8: scalar outside its own range is an invalid range.
#[tokio::test]
async fn cell_08_scalar_outside_own_range_is_rejected() {
    let gate = MatrixGate::new(ranged(2, 3, 2));
    let me = Identity::generate();
    let mut intro = intro_for(ranged(2, 3, 2));
    intro.version = 1;
    let (c, h) = run_known(&gate, &me, ranged(2, 3, 2), intro).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 2 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");

    let mut intro = intro_for(ranged(2, 3, 2));
    intro.version = 4;
    let (c, h) = run_known(&gate, &me, ranged(2, 3, 2), intro).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 2 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
}

/// Cell 9: intro scalar outside host range but the intersection selects highest.
#[tokio::test]
async fn cell_09_scalar_outside_host_range_but_intersection_exists() {
    let (c, h) = accepted_pair(ranged(3, 3, 3), ranged(2, 3, 2)).await;
    assert_eq!(c.unwrap().session_version, 3);
    assert_eq!(h.unwrap().session_version, 3);
}

/// Cell 10: controller [3,4] vs host [2,3] selects 3; verdict scalar 2 is not
/// a contradiction.
#[tokio::test]
async fn cell_10_controller_34_against_host_23_selects_three() {
    let (c, h) = accepted_pair(ranged(2, 3, 2), ranged(3, 4, 3)).await;
    assert_eq!(c.unwrap().session_version, 3);
    assert_eq!(h.unwrap().session_version, 3);
}

/// R1 regression: non-incompatibility refusal reasons are preserved when the
/// host scalar (host minimum generation) is below the controller range.
#[tokio::test]
async fn refusal_reasons_are_preserved_when_host_scalar_is_below_controller_range() {
    // Host [2,3] scalar 2 refuses an unknown controller with PairingRequired.
    let gate = MatrixGate {
        known_all: false,
        ..MatrixGate::new(ranged(2, 3, 2))
    };
    let me = Identity::generate();
    let (c, h) = run_with(
        &gate,
        &me,
        ranged(3, 4, 3),
        intro_for(ranged(3, 4, 3)),
        Some(*gate.me.public()),
        None,
        None,
    )
    .await;
    assert_eq!(problem(c), Problem::PairingRequired);
    assert_eq!(host_error(h), "refused the controller: PairingRequired");

    // Host [2,3] scalar 2 refuses a terminal session with TerminalUnavailable.
    let gate = MatrixGate::new(ranged(2, 3, 2));
    let me = Identity::generate();
    let mut intro = intro_for(ranged(3, 4, 3));
    intro.mode = SessionMode::Terminal;
    let (c, h) = run_with(
        &gate,
        &me,
        ranged(3, 4, 3),
        intro,
        Some(*gate.me.public()),
        None,
        None,
    )
    .await;
    assert_eq!(problem(c), Problem::TerminalUnavailable);
    assert_eq!(host_error(h), "refused the controller: TerminalUnavailable");
}

/// Cell 11: selected outside range or below the verdict scalar is rejected.
#[tokio::test]
async fn cell_11_inconsistent_selected_is_rejected_by_controller() {
    let policy = ranged(3, 4, 3);
    let intro = intro_for(policy);
    for selected in [2, 5] {
        let verdict = HostVerdict {
            version: 2,
            refused: None,
            selected_session_version: Some(selected),
            capabilities: None,
        };
        let err = finish_against_verdict(&verdict, policy, intro.clone()).await;
        assert_eq!(
            problem(err),
            Problem::PeerIncompatible {
                peer: selected,
                ours: 3
            }
        );
    }
    // A coherent selection for [3,4] is accepted.
    let ok = finish_against_verdict(
        &HostVerdict {
            version: 2,
            refused: None,
            selected_session_version: Some(4),
            capabilities: None,
        },
        policy,
        intro.clone(),
    )
    .await;
    assert_eq!(ok.unwrap().session_version, 4);

    // Selected below the host scalar (host minimum) is a contradiction.
    let policy = ranged(2, 4, 2);
    let intro = intro_for(policy);
    let err = finish_against_verdict(
        &HostVerdict {
            version: 3,
            refused: None,
            selected_session_version: Some(2),
            capabilities: None,
        },
        policy,
        intro,
    )
    .await;
    assert_eq!(problem(err), Problem::PeerIncompatible { peer: 2, ours: 2 });
}

/// Cell 12: controller floor exceeded terminates and records a local audit event.
#[tokio::test]
async fn cell_12_controller_floor_exceeded_terminates_and_audits_locally() {
    let gate = MatrixGate::new(ranged(2, 2, 2));
    let me = Identity::generate();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink: Arc<dyn Fn(SessionAuditEvent) + Send + Sync> = {
        let events = events.clone();
        Arc::new(move |event| events.lock().unwrap().push(event))
    };
    let intro = intro_for(ranged(2, 3, 3));
    let key = Some(*gate.me.public());
    let (c, h) = run_with(&gate, &me, ranged(2, 3, 3), intro, key, None, Some(sink)).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 3 });
    assert!(h.is_err(), "the host must not receive a confirmation");
    assert_eq!(
        *events.lock().unwrap(),
        vec![SessionAuditEvent::ControllerFloorExceeded {
            selected: 2,
            floor: 3
        }]
    );
}

/// Cell 13: host floor above the intersection maximum refuses Incompatible
/// and does not store a pairing.
#[tokio::test]
async fn cell_13_host_floor_above_selection_refuses_without_storing_pairing() {
    let gate = MatrixGate::pairing();
    // Host [2,3] with floor 3; controller [2,2] gives intersection max 2.
    let gate = MatrixGate {
        policy: ranged(2, 3, 3),
        ..gate
    };
    let me = Identity::generate();
    let (c, h) = run_with(
        &gate,
        &me,
        ranged(2, 2, 2),
        intro_for(ranged(2, 2, 2)),
        None,
        Some(CODE),
        None,
    )
    .await;
    assert!(matches!(problem(c), Problem::PeerIncompatible { .. }));
    assert_eq!(host_error(h), "refused the controller: Incompatible");
    assert!(!gate.pairing.is_known(me.public()));
    assert!(!gate.pairing.state().locked);

    // A later compatible controller can still pair on the same host.
    let other = Identity::generate();
    let (c, h) = run_with(
        &gate,
        &other,
        ranged(2, 3, 2),
        intro_for(ranged(2, 3, 2)),
        None,
        Some(CODE),
        None,
    )
    .await;
    assert_eq!(c.unwrap().session_version, 3);
    assert_eq!(h.unwrap().admission, Admission::Paired);
    assert!(gate.pairing.is_known(other.public()));
}

/// A new host does not count version mismatch or invalid range as pairing
/// failures: repeated attempts never lock pairing or store a pair.
#[tokio::test]
async fn new_host_does_not_charge_pairing_failures_for_version_mismatch() {
    let gate = MatrixGate::pairing();
    let me = Identity::generate();
    for _ in 0..MAX_FAILURES + 2 {
        let (c, h) = run_with(
            &gate,
            &me,
            legacy(),
            intro_for(legacy()),
            None,
            Some(CODE),
            None,
        )
        .await;
        assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 1 });
        assert_eq!(host_error(h), "refused the controller: Incompatible");
        assert!(!gate.pairing.is_known(me.public()));
        assert!(!gate.pairing.state().locked);
    }

    // The same host still accepts a compatible pairing after all those attempts.
    let (c, h) = run_with(
        &gate,
        &me,
        ranged(2, 2, 2),
        intro_for(ranged(2, 2, 2)),
        None,
        Some(CODE),
        None,
    )
    .await;
    assert_eq!(c.unwrap().session_version, 2);
    assert_eq!(h.unwrap().admission, Admission::Paired);
    assert!(gate.pairing.is_known(me.public()));
}

/// The new controller reports both the Incompatible verdict and the G3
/// plaintext Malformed reply as final incompatibility, so callers do not
/// auto-retry the same host.
#[tokio::test]
async fn new_controller_stops_after_incompatible_or_malformed() {
    let gate = MatrixGate::new(legacy());
    let me = Identity::generate();
    let (c, _h) = run_known(&gate, &me, ranged(2, 2, 2), intro_for(ranged(2, 2, 2))).await;
    let error = problem(c);
    assert_eq!(error, Problem::PeerIncompatible { peer: 1, ours: 2 });
    assert!(error.is_final());

    let err = finish_against_reply(HandshakeReply {
        error: Some(HandshakeError::Malformed),
        ..Default::default()
    })
    .await;
    let error = problem(err);
    assert_eq!(
        error,
        Problem::PeerIncompatible {
            peer: 1,
            ours: SESSION_VERSION
        }
    );
    assert!(error.is_final());
}

/// Build flag release rule: default builds keep SESSION 1 wire; the
/// `session2` feature emits version 2 and the range append.
#[test]
fn controller_intro_wire_follows_the_session2_build_flag() {
    let intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        false,
        vec![],
        false,
    );
    #[cfg(not(feature = "session2"))]
    {
        assert_eq!(SESSION_VERSION, 1);
        assert_eq!(intro.version, 1);
        assert_eq!(intro.session_range, None);
    }
    #[cfg(feature = "session2")]
    {
        assert_eq!(SESSION_VERSION, 2);
        assert_eq!(intro.version, 2);
        assert_eq!(intro.session_range, Some([2, 2]));
    }
}

/// Extension axis: a direct QUIC connection (direct TLS config and lanes)
/// carries the same SESSION matrix as the relay path.
#[tokio::test]
async fn axis_direct_connection_uses_the_same_session_matrix() {
    use crate::lanes::{Inbox, accept_direct, first_stream, open_lane};
    use quinn::SendStream;

    async fn direct_handshake(
        gate: &MatrixGate,
        me: &Identity,
        ctrl_policy: SessionPolicy,
        intro: ControllerIntro,
    ) -> (Result<Initiated>, Result<Responded>) {
        let (client, server) = crate::tests::quic_pair().await;
        let mut host_inbox = Inbox::new();
        let mut ctrl_inbox = Inbox::new();
        let host_accept = tokio::spawn(accept_direct(
            server.clone(),
            7,
            host_inbox.feed.clone(),
            None,
        ));
        let ctrl_accept = tokio::spawn(accept_direct(
            client.clone(),
            7,
            ctrl_inbox.feed.clone(),
            None,
        ));
        let mut host_send = open_lane(&server, 7, SessionLane::Control).await.unwrap();
        let mut ctrl_send = open_lane(&client, 7, SessionLane::Control).await.unwrap();
        let (initiator, init) = initiate_with_policy(
            InitiatorParams {
                code: PAIR_CODE,
                me,
                host_key: Some(*gate.me.public()),
                pairing: None,
                intro: &intro,
            },
            ctrl_policy,
            None,
        )
        .unwrap();
        let c = async move {
            let mut recv = first_stream(&mut ctrl_inbox.control, STEP_TIMEOUT)
                .await
                .unwrap();
            let result = initiator.finish(&mut recv, &mut ctrl_send).await;
            host_accept.abort();
            ctrl_accept.abort();
            result
        };
        let h = async move {
            let mut confirm_in = first_stream(&mut host_inbox.control, STEP_TIMEOUT)
                .await
                .unwrap();
            let (mut r, _) = respond::<SendStream, tokio::io::Empty, _>(
                &init,
                &mut host_send,
                async { Ok(tokio::io::empty()) },
                gate.params(),
            )
            .await?;
            let mut buf = Vec::new();
            read_frame(&mut confirm_in, 1 << 16, &mut buf).await?;
            r.opener.open(&mut buf)?;
            let _: Confirm = framing::decode_known(&buf)?;
            Ok(r)
        };
        tokio::join!(c, h)
    }

    // New [2,3] controller against new [2,2] host selects 2 over direct.
    let gate = MatrixGate::new(ranged(2, 2, 2));
    let me = Identity::generate();
    let (c, h) = direct_handshake(&gate, &me, ranged(2, 3, 2), intro_for(ranged(2, 3, 2))).await;
    assert_eq!(c.unwrap().session_version, 2);
    assert_eq!(h.unwrap().session_version, 2);

    // Legacy controller against new host is incompatible over direct too.
    let gate = MatrixGate::new(ranged(2, 2, 2));
    let me = Identity::generate();
    let (c, h) = direct_handshake(&gate, &me, legacy(), intro_for(legacy())).await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 1 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
}

/// Extension axis: the web console runs its controller on the server side
/// (`ControllerService`), so the browser cannot select or override the SESSION
/// generation; the release build policy decides it.
#[test]
fn axis_web_console_uses_server_side_controller_version() {
    use crate::controller::ConnectOptions;
    let opts: ConnectOptions = serde_json::from_value(serde_json::json!({
        "version": 2,
        "sessionVersion": 2,
        "sessionRange": [2, 3],
        "sessionFloor": 99
    }))
    .unwrap();
    assert_eq!(opts, ConnectOptions::default());
    assert_eq!(session_policy(), SessionPolicy::release());
    // The decision itself is `controller::open_link` -> `secure::initiate`
    // running in the server-side controller process, not in the browser.
    let intro = controller_intro(
        "web",
        "web",
        QualitySettings::default(),
        false,
        vec![],
        false,
    );
    assert_eq!(intro.version, SessionPolicy::release().scalar());
    assert_eq!(intro.session_range, SessionPolicy::release().range_wire());
}

/// Extension axis: mobile uses the same shared controller service and release
/// policy (see the matching contract test in `airhand-mobile`).
#[test]
fn axis_mobile_uses_the_shared_session_matrix() {
    assert_eq!(session_policy(), SessionPolicy::release());
    let policy = session_policy();
    assert_eq!(policy.min, SESSION_VERSION);
    assert_eq!(policy.range_wire(), SessionPolicy::release().range_wire());
    // Representative cells resolved by the shared policy functions.
    assert_eq!(host_select(ranged(2, 2, 2), 2, Some([2, 3])), Ok(2));
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, None), Ok(2));
}
