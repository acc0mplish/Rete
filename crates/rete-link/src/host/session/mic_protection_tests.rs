#[tokio::test]
async fn mic_protection_blocked_until_explicit_enable_and_retires_active_epoch() {
    let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
    let arbiter = hub.exclusive_arbiter();
    h.change_mic_protection(MicProtection::Blocked);
    h.confirm();
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.until(|m| mic_refusal(std::slice::from_ref(m), ReasonCode::ApprovalDenied)).await;
    assert_eq!(arbiter.holder("media.mic"), None);
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));

    h.change_mic_protection(MicProtection::Protected(1));
    h.settle().await;
    assert_eq!(arbiter.holder("media.mic"), None);
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
    h.express.mic(vec![1]);
    assert_eq!(h.log.take(), [Call::Mic(vec![1])]);

    // Deliver only the recovered epoch, as a coalescing platform watch can.
    assert!(!h.received().await.iter().any(protection_required));
    h.change_mic_protection(MicProtection::Protected(2));
    h.until(protection_required).await;
    assert_eq!(arbiter.holder("media.mic"), None);
    h.express.mic(vec![2]);
    let calls = h.log.take();
    assert!(calls.contains(&Call::Request(Request::Mic(false))));
    assert!(!calls.contains(&Call::Request(Request::Mic(true))));
    assert!(!calls.contains(&Call::Mic(vec![2])));
    assert!(!h.task.is_finished());

    h.send(ControllerMsg::Mic { enabled: false }).await;
    h.settle().await;
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(false))));
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
    assert!(arbiter.holder("media.mic").is_some());
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
    assert_eq!(arbiter.holder("media.mic"), None);
}

#[tokio::test]
async fn mic_protection_retires_pending_approval_across_epoch_change() {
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
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.until(|m| matches!(m, HostMsg::ApprovalNotice(n) if n.state == 0)).await;

    h.change_mic_protection(MicProtection::Protected(2));
    hub.send(EnforcementSignal::PolicyDecision {
        session_id: Some(h.session_id),
        module: "media.mic".to_owned(),
        decision: allow_unconstrained(),
        now: unix_now(),
    });
    let messages = h.until(|m| matches!(m, HostMsg::ApprovalNotice(n) if n.state == 2)).await;
    assert!(!messages.iter().any(|m| matches!(m, HostMsg::ApprovalNotice(n) if n.state == 1)));
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

#[tokio::test]
async fn mic_protection_retires_waiting_arrival_before_earlier_turn_resolves() {
    let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
    let arbiter = hub.exclusive_arbiter();
    let earlier = arbiter.note_arrival("media.mic", h.session_id + 1);
    h.change_mic_protection(MicProtection::Protected(1));
    h.confirm();
    h.settle().await;
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.settle().await;
    assert_eq!(arbiter.holder("media.mic"), None);

    h.change_mic_protection(MicProtection::Protected(2));
    assert!(mic_refusal(&h.until(protection_required).await, ReasonCode::ApprovalDenied));
    arbiter.resolve_arrival(earlier);
    let later = arbiter.note_arrival("media.mic", h.session_id + 1);
    tokio::time::timeout(
        Duration::from_secs(2),
        arbiter.wait_turn("media.mic", h.session_id + 1, later),
    ).await.unwrap();
    arbiter.resolve_arrival(later);
    assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}


#[tokio::test]
async fn mic_protection_discards_open_that_completes_in_a_new_epoch() {
    let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
    h.change_mic_protection(MicProtection::Protected(1));
    *h.protection_during_open.lock().unwrap() = Some(MicProtection::Protected(2));
    h.confirm();
    h.send(ControllerMsg::Mic { enabled: true }).await;
    h.until(|m| mic_refusal(std::slice::from_ref(m), ReasonCode::ApprovalDenied)).await;

    assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    h.express.mic(vec![8]);
    let calls = h.log.take();
    assert!(calls.contains(&Call::Request(Request::Mic(true))));
    assert!(calls.contains(&Call::Request(Request::Mic(false))));
    assert!(!calls.contains(&Call::Mic(vec![8])));
    assert!(!h.task.is_finished());
    drop(h.to_host);
    assert!(h.task.await.unwrap().is_ok());
}

#[tokio::test]
async fn losing_control_during_open_releases_without_privacy_warning() {
    for initial in [MicProtection::Plain, MicProtection::Protected(1)] {
        let (mut h, hub, _) = with_mic_decision(allow_unconstrained());
        h.change_mic_protection(initial);
        *h.protection_during_open.lock().unwrap() = Some(MicProtection::NoControl);
        h.confirm();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        assert!(!h.until(control_refusal).await.iter().any(protection_required));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        h.express.mic(vec![8]);
        let calls = h.log.take();
        assert!(calls.contains(&Call::Request(Request::Mic(false))));
        assert!(!calls.contains(&Call::Mic(vec![8])));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }
}

#[tokio::test]
async fn losing_control_retires_pending_mic_without_privacy_warning() {
    use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};

    for initial in [MicProtection::Plain, MicProtection::Protected(1)] {
        let (mut h, hub, _) = with_mic_decision(Decision::pending(ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: unix_now() + 3600,
        }));
        h.change_mic_protection(initial);
        h.confirm();
        let id = pending_mic_id(&mut h).await;
        h.change_mic_protection(MicProtection::NoControl);
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(h.session_id),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h.until(control_refusal).await;
        assert!(!messages.iter().any(protection_required));
        assert!(messages.iter().any(|m| matches!(m,
            HostMsg::ApprovalNotice(n) if n.request_id == id && n.state == 2)));
        h.change_mic_protection(initial);
        h.settle().await;
        assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }
}
