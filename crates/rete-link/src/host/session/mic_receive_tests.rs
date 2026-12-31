impl Harness {
    fn change_mic_protection(&self, protection: MicProtection) {
        *self.mic_protection.lock().unwrap() = protection;
        self.events.try_send(809).unwrap();
    }
}

fn protection_required(message: &HostMsg) -> bool {
    matches!(message, HostMsg::Mic {
        state: rete_proto::session::MicState::Failed,
        detail: Some(detail),
    } if detail == "input-protection-required")
}

#[tokio::test]
async fn queued_enables_keep_their_receive_epoch_while_waiting_for_turn() {
    let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
    let arbiter = hub.exclusive_arbiter();
    let earlier = arbiter.note_arrival("media.mic", h.session_id + 1);
    h.change_mic_protection(MicProtection::Protected(1));
    h.confirm();
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    h.change_mic_protection(MicProtection::Protected(2));
    h.until(protection_required).await;
    arbiter.resolve_arrival(earlier);
    let later = arbiter.note_arrival("media.mic", h.session_id + 1);
    tokio::time::timeout(
        Duration::from_secs(2),
        arbiter.wait_turn("media.mic", h.session_id + 1, later),
    )
    .await
    .unwrap();
    arbiter.resolve_arrival(later);
    h.settle().await;
    assert_eq!(arbiter.holder("media.mic"), None);
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

#[tokio::test]
async fn early_enables_without_arbiter_cannot_inherit_restored_protection() {
    let mut h = unconfirmed(Admission::Known);
    h.change_mic_protection(MicProtection::Blocked);
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.change_mic_protection(MicProtection::Protected(1));
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.change_mic_protection(MicProtection::Protected(2));
    h.confirm();
    let mut messages = h.until(protection_required).await;
    messages.extend(h.received().await);
    assert_eq!(
        messages.iter().filter(|m| protection_required(m)).count(),
        2
    );
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

async fn pending_mic_id(h: &mut Harness) -> [u8; 16] {
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.until(|m| matches!(m, HostMsg::ApprovalNotice(n) if n.state == 0))
        .await
        .into_iter()
        .find_map(|m| match m {
            HostMsg::ApprovalNotice(n) if n.state == 0 => Some(n.request_id),
            _ => None,
        })
        .unwrap()
}

#[tokio::test]
async fn unbound_allow_for_a_retires_protected_b_without_promoting_it() {
    use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};

    let (mut h, hub, _) = with_mic_decision(Decision::pending(ApprovalRequest {
        approver: Approver::HostUser,
        module: rete_module::manifest::ModuleId::new("media.mic"),
        peer: PeerKeyHash::zero(),
        params_hash: ParamsHash::zero(),
        expires_at: unix_now() + 3600,
    }));
    h.change_mic_protection(MicProtection::Protected(1));
    h.confirm();
    let a = pending_mic_id(&mut h).await;
    h.change_mic_protection(MicProtection::Protected(2));
    let retired = h.until(protection_required).await;
    assert!(retired.iter().any(|m| matches!(m,
        HostMsg::ApprovalNotice(n) if n.request_id == a && n.state == 2)));
    let b = pending_mic_id(&mut h).await;
    assert_ne!(a, b);
    hub.send(EnforcementSignal::PolicyDecision {
        session_id: Some(h.session_id),
        module: "media.mic".to_owned(),
        decision: allow_unconstrained(),
        now: unix_now(),
    });
    let messages = h.until(protection_required).await;
    assert!(mic_refusal(&messages, ReasonCode::ApprovalDenied));
    assert!(messages.iter().any(|m| matches!(m,
        HostMsg::ApprovalNotice(n) if n.request_id == b && n.state == 2)));
    assert!(
        !messages
            .iter()
            .any(|m| matches!(m, HostMsg::ApprovalNotice(n) if n.state == 1))
    );
    assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    assert_ne!(pending_mic_id(&mut h).await, b);
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

#[tokio::test]
async fn protected_enable_without_a_receive_stamp_fails_closed() {
    let mut h = unconfirmed(Admission::Known);
    h.change_mic_protection(MicProtection::Protected(7));
    // Deliberately bypass the normal receive hook.
    h.to_host.send(Request::Mic(true)).await.unwrap();
    h.confirm();
    assert!(mic_refusal(
        &h.until(protection_required).await,
        ReasonCode::ApprovalDenied
    ));
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

fn control_refusal(message: &HostMsg) -> bool {
    mic_refusal(std::slice::from_ref(message), ReasonCode::SessionModeForbidden)
}

#[tokio::test]
async fn no_control_receipt_cannot_inherit_control_after_confirmation() {
    assert!(!MicProtection::NoControl.permits(MicProtection::NoControl));
    for restored in [MicProtection::Plain, MicProtection::Protected(4)] {
        let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
        let arbiter = hub.exclusive_arbiter();
        h.change_mic_protection(MicProtection::NoControl);
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.change_mic_protection(restored);
        h.confirm();
        let messages = h.until(control_refusal).await;
        assert!(!messages.iter().any(protection_required));
        assert!(!messages.iter().any(|m| matches!(m, HostMsg::ApprovalNotice(n) if !is_file_transfer_request_id(n.request_id))));
        assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
        assert_eq!(arbiter.holder("media.mic"), None);

        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
        assert!(arbiter.holder("media.mic").is_some());
        h.change_mic_protection(MicProtection::NoControl);
        h.send(ControllerMsg::Mic { enabled: false }).await;
        assert!(!h.received().await.iter().any(protection_required));
        assert!(h.log.take().contains(&Call::Request(Request::Mic(false))));
        assert_eq!(arbiter.holder("media.mic"), None);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }
}

#[tokio::test]
async fn no_control_receipt_retires_active_plain_mic_even_after_recovery() {
    let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
    activate_mic(&mut h).await;
    // Only the synchronous receive hook sees the transient loss.
    *h.mic_protection.lock().unwrap() = MicProtection::NoControl;
    h.express.received_control(h.session_id, &ControllerMsg::Mic { enabled: true });
    *h.mic_protection.lock().unwrap() = MicProtection::Plain;
    h.to_host.send(Request::Mic(true)).await.unwrap();
    assert!(!h.until(control_refusal).await.iter().any(protection_required));
    let calls = h.log.take();
    assert!(calls.contains(&Call::Request(Request::Mic(false))));
    assert!(!calls.contains(&Call::Request(Request::Mic(true))));
    assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}
