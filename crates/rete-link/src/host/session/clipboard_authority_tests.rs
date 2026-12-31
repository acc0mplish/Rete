type ClipboardWatch = Arc<Mutex<Option<watch::Receiver<Option<Arc<()>>>>>>;

impl Log {
    fn clipboard_authority(&self) -> ClipboardAuthority {
        let slot = self.1.lock().unwrap();
        let Some(changes) = slot.as_ref() else {
            return ClipboardAuthority::Plain;
        };
        if changes.has_changed().is_err() {
            return ClipboardAuthority::Disabled;
        }
        match changes.borrow().as_ref() {
            Some(owner) => ClipboardAuthority::Guarded(Arc::downgrade(owner)),
            None => ClipboardAuthority::Disabled,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum GrantCase {
    Plain,
    Current,
    Off,
    Reacquired,
    InitiallyOff,
    Closed,
    Viewer,
}

#[tokio::test]
async fn delayed_file_grant_requires_original_live_clipboard() {
    use GrantCase::*;
    use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};

    for case in [Plain, Current, Off, Reacquired, InitiallyOff, Closed, Viewer] {
        let decision = Decision::pending(ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("clipboard.files"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: unix_now() + 3600,
        });
        let (mut h, hub, _records) = clipboard_files_decision(decision);
        let initial = (!matches!(case, InitiallyOff)).then(|| Arc::new(()));
        let (sender, changes) = watch::channel(initial);
        if !matches!(case, Plain) {
            *h.log.1.lock().unwrap() = Some(changes);
        }
        h.confirm();
        h.settle().await;
        let (offer, mut peer) = test_remote_offer(71).await;
        h.to_host.send(Request::ClipboardFiles(offer)).await.unwrap();
        let messages = h.until(|m| matches!(m, HostMsg::ApprovalNotice(n) if !is_file_transfer_request_id(n.request_id) && n.state == 0)).await;
        let id = messages.iter().find_map(|m| match m {
            HostMsg::ApprovalNotice(n) if !is_file_transfer_request_id(n.request_id) && n.state == 0 => Some(n.request_id),
            _ => None,
        }).expect("pending approval");
        assert!(!has_file_ready(&mut peer, 71));
        assert!(!h.log.take().iter().any(is_file_dispatch));

        // Retain the old allocation to prove that liveness alone cannot authorize it.
        let _old = sender.borrow().clone();
        match case {
            Plain | Current => {}
            Closed => drop(sender),
            Off => { sender.send_replace(None); }
            Reacquired | InitiallyOff => {
                sender.send_replace(None);
                sender.send_replace(Some(Arc::new(())));
            }
            Viewer => {
                h.policy.send(true).unwrap();
                h.until(|m| matches!(m, HostMsg::ViewOnly { on: true, .. })).await;
            }
        }
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let approved = matches!(case, Plain | Current);
        let messages = h.until(|m| match m {
            HostMsg::ApprovalNotice(n) if !is_file_transfer_request_id(n.request_id) => approved,
            HostMsg::ModuleRefusal(_) => !approved,
            _ => false,
        }).await;
        let states: Vec<_> = messages.iter().filter_map(|m| match m {
            HostMsg::ApprovalNotice(n) if n.request_id == id => Some(n.state),
            _ => None,
        }).collect();
        assert_eq!(states, [if approved { 1 } else { 2 }], "{case:?}");
        if !approved {
            let reason = if matches!(case, Viewer) {
                ReasonCode::SessionModeForbidden
            } else {
                ReasonCode::ApprovalDenied
            };
            assert!(clipboard_files_refusal(&messages, reason), "{case:?}");
        }
        assert_eq!(has_file_ready(&mut peer, 71), !approved, "{case:?}");
        assert_eq!(h.log.take().iter().any(is_file_dispatch), approved, "{case:?}");
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }
}

fn is_file_dispatch(call: &Call) -> bool {
    matches!(call, Call::Request(Request::ClipboardFiles(_)))
}

type ReleaseGate = (oneshot::Sender<()>, oneshot::Receiver<bool>);
type ClipboardSource = watch::Sender<Option<Arc<()>>>;

#[derive(Clone, Default)]
struct Log(
    Arc<Mutex<Vec<Call>>>,
    ClipboardWatch,
    Arc<Mutex<Option<ClipboardSource>>>,
    Arc<Mutex<Option<ReleaseGate>>>,
    Arc<Mutex<usize>>,
);

impl Log {
    fn revoke_input(&self) {
        *self.4.lock().unwrap() += 1;
    }

    fn input_revocations(&self) -> usize {
        *self.4.lock().unwrap()
    }

    fn revoke_clipboard(&self) {
        if let Some(source) = self.2.lock().unwrap().as_ref() {
            source.send_replace(None);
        }
    }

    async fn delay_release(&self) -> Result<()> {
        let gate = self.3.lock().unwrap().take();
        if let Some((entered, resume)) = gate {
            entered.send(()).unwrap();
            if resume.await.unwrap() {
                anyhow::bail!("synthetic microphone release failure");
            }
        }
        Ok(())
    }
}

#[tokio::test]
async fn driver_revokes_clipboard_before_active_mic_release_can_suspend() {
    for fail in [false, true] {
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        assert!(h.log.clipboard_authority().matches(&ClipboardAuthority::Plain));
        let (source, changes) = watch::channel(Some(Arc::new(())));
        *h.log.1.lock().unwrap() = Some(changes);
        *h.log.2.lock().unwrap() = Some(source);
        let original = h.log.clipboard_authority();
        assert!(original.matches(&h.log.clipboard_authority()));
        let ClipboardAuthority::Guarded(generation) = original else {
            panic!("expected guarded clipboard");
        };
        let (entered, waiting) = oneshot::channel();
        let (resume, gate) = oneshot::channel();
        *h.log.3.lock().unwrap() = Some((entered, gate));
        assert_eq!(h.log.input_revocations(), 0);
        drop(h.to_host);
        tokio::select! {
            result = waiting => result.unwrap(),
            _ = &mut h.task => panic!("active mic release skipped"),
        }
        assert_eq!(h.log.input_revocations(), 1);
        assert_eq!(generation.strong_count(), 0);
        assert!(matches!(h.log.clipboard_authority(), ClipboardAuthority::Disabled));
        assert!(hub.exclusive_arbiter().holder("media.mic").is_some());
        resume.send(fail).unwrap();
        assert!(h.task.await.unwrap().is_ok());
        assert_eq!(h.log.input_revocations(), 1);
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(h.mic_release_observed.lock().unwrap().as_slice(), &[true]);
        assert!(matches!(h.log.clipboard_authority(), ClipboardAuthority::Disabled));
    }
}
