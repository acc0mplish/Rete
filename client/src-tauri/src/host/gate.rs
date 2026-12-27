//! 被控端的端到端身份和授权（协议见 `rete_proto::handshake`）：本机的身份密钥、配对码、配对过的控制端。
//!
//! * 都保存在 config.toml 里（`[host]`、`[[paired]]`，见 [`crate::config`]），身份密钥和配对码加密保存；
//! * 配对的规则（没配对过的都要配对码、连错几次暂停、换码之后旧握手作废）和 Android 共用，在
//!   [`rete_link::host::pairing`]；这里只管保存到哪里、托盘里显示什么；
//! * 更换控制码时配对码也换一个、配对过的控制端全部忘掉（见 [`DesktopGate::reset`]）。

use std::path::Path;
use std::sync::{Arc, LazyLock};
use tokio::sync::watch;

use rete_approval::{
    ApprovalGrantBinding, ApprovalGrantOutcome, AuditError, CancelVerdict, Ed25519Crypto,
    GrantLedger, RemoteApprovalOutcome,
};
use rete_link::enforcement::EnforcementHub;
use rete_link::host::{Admitted, Gate, HostLimits, Pairing, PairingState, PairingStore};
use rete_link::secure::{Identity, PairingAttempt, hex};
use rete_module::constraints::Timestamp;
use rete_module::decision::{Decision, StalePolicyState};
use rete_module::identity::{IdentityCrypto, derive_device_id};
use rete_module::policy::{
    PolicyEnforcementRequest, PolicyEvaluationRequest, PolicyVerifyContext, ReceiveOutcome,
};
use rete_module::reason::ReasonCode;
use rete_proto::handshake::PublicKey;
use tracing::{info, warn};

use super::lifecycle::{self, LifecycleDispatcher};
use super::m1::{
    ApprovalOutcomeIntake, GrantExpiryReport, HostM1, HostM1Error, PolicyBundleIntake,
    PolicyBundleReceipt, SessionCleanupReport,
};
use super::optional_runtime::OptionalRuntime;
use crate::config;
use crate::status::StatusHub;

static VIEW_ONLY: LazyLock<watch::Sender<bool>> =
    LazyLock::new(|| watch::Sender::new(config::settings().host_view_only));

static ENFORCEMENT: LazyLock<Arc<EnforcementHub>> = LazyLock::new(|| {
    Arc::new(EnforcementHub::with_audit(Arc::new(
        crate::audit::HostAuditSink::default_host(),
    )))
});

/// Host-wide M1 enforcement hub shared by policy, runtime toggles and sessions.
pub(crate) fn enforcement() -> Arc<EnforcementHub> {
    ENFORCEMENT.clone()
}

/// Builds an enforcement hub whose durable audit sink writes to `path`.
#[cfg(test)]
pub(crate) fn enforcement_with_audit_path(
    path: impl Into<std::path::PathBuf>,
) -> Arc<EnforcementHub> {
    Arc::new(EnforcementHub::with_audit(Arc::new(
        crate::audit::HostAuditSink::new(path),
    )))
}

pub struct DesktopGate {
    identity: Identity,
    pairing: Pairing,
    hub: StatusHub,
    enforcement: Arc<EnforcementHub>,
    lifecycle: Arc<LifecycleDispatcher>,
    optional_runtime: Arc<OptionalRuntime>,
    m1: Arc<HostM1>,
    #[cfg(test)]
    _test_ledger_dir: Option<TestLedgerDir>,
}

#[cfg(test)]
struct TestLedgerDir(std::path::PathBuf);

#[cfg(test)]
impl Drop for TestLedgerDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 配对状态写进 config.toml，托盘里显示配对码、暂停了没有、配对过几个
struct ConfigStore(StatusHub);

impl PairingStore for ConfigStore {
    fn changed(&self, state: &PairingState) {
        if let Err(e) = config::save_pairing_state(state) {
            warn!("can't save the pairing state: {e:#}");
        }
        publish(&self.0, state);
    }
}

fn publish(hub: &StatusHub, state: &PairingState) {
    let pairing = Some(state.code.clone());
    let (locked, paired) = (state.locked, state.paired.len());
    hub.send_if_modified(|s| {
        let changed =
            s.host.pairing != pairing || s.host.pairing_locked != locked || s.host.paired != paired;
        s.host.pairing = pairing;
        s.host.pairing_locked = locked;
        s.host.paired = paired;
        changed
    });
}

impl DesktopGate {
    /// 读出 config.toml 里的身份、配对码、配对过的控制端；没有的生成并保存（写不进去的只在这次运行里有效）
    pub fn load(hub: StatusHub) -> Arc<Self> {
        #[cfg(test)]
        {
            Self::load_for_test(hub)
        }
        #[cfg(not(test))]
        {
            Self::load_with_enforcement(hub, enforcement())
        }
    }

    /// Builds the gate with an injected enforcement hub and opens the
    /// default persistent host grant ledger beside the host audit log.
    ///
    /// Ledger open/restore failures are retained by [`HostM1`] so approval
    /// and grant operations fail closed instead of silently allowing.
    #[cfg_attr(test, allow(dead_code))]
    pub(crate) fn load_with_enforcement(
        hub: StatusHub,
        enforcement: Arc<EnforcementHub>,
    ) -> Arc<Self> {
        let ledger = crate::audit::open_default_grant_ledger();
        Arc::new(Self::build(hub, enforcement, lifecycle::host(), ledger))
    }

    /// Builds the gate with an injected enforcement hub and a lifecycle
    /// dispatcher (tests) using an unavailable ledger unless explicitly
    /// injected.
    pub(crate) fn load_with_lifecycle(
        hub: StatusHub,
        enforcement: Arc<EnforcementHub>,
        lifecycle: Arc<LifecycleDispatcher>,
    ) -> Arc<Self> {
        #[cfg(test)]
        let ledger = Err(AuditError::Path(
            "test lifecycle gate has no grant ledger".to_owned(),
        ));
        #[cfg(not(test))]
        let ledger = crate::audit::open_default_grant_ledger();
        Arc::new(Self::build(hub, enforcement, lifecycle, ledger))
    }

    /// Builds the gate with an injected enforcement hub and an explicit audit
    /// log path; the persistent grant ledger is opened beside that path.
    #[cfg(test)]
    pub(crate) fn load_with_enforcement_and_audit_path(
        hub: StatusHub,
        enforcement: Arc<EnforcementHub>,
        audit_log_path: impl AsRef<Path>,
    ) -> Arc<Self> {
        let ledger = crate::audit::open_grant_ledger_at(audit_log_path);
        Arc::new(Self::build(hub, enforcement, lifecycle::host(), ledger))
    }

    /// Test helper that starts the gate with temporary audit/ledger paths.
    #[cfg(test)]
    pub(crate) fn load_for_test(hub: StatusHub) -> Arc<Self> {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rete-gate-ledger-{}-{nanos}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create test ledger directory");
        let ledger = crate::audit::open_grant_ledger_at(dir.join("audit.log"));
        let mut gate = Self::build(hub, enforcement(), lifecycle::host(), ledger);
        gate._test_ledger_dir = Some(TestLedgerDir(dir));
        Arc::new(gate)
    }

    fn build(
        hub: StatusHub,
        enforcement: Arc<EnforcementHub>,
        lifecycle: Arc<LifecycleDispatcher>,
        ledger: Result<GrantLedger, AuditError>,
    ) -> Self {
        hub.send_modify(|s| s.host.view_only = Some(*VIEW_ONLY.borrow()));
        let saved = config::host_security();
        let identity = match saved.key {
            Some(k) => Identity::from_private(k),
            None => {
                let id = Identity::generate();
                if let Err(e) = config::save_host_key(id.private()) {
                    warn!(
                        "can't save this computer's identity ({e:#}); controllers will see a new one after a restart"
                    );
                }
                info!(key = %hex(id.public()), "created this computer's end-to-end identity");
                id
            }
        };
        let pairing = Pairing::new(Some(saved.pairing), ConfigStore(hub.clone()));
        let state = pairing.state();
        info!(key = %hex(identity.public()), paired = state.paired.len(), "host identity loaded");
        publish(&hub, &state);
        let optional_runtime = Arc::new(OptionalRuntime::from_config(
            Some(enforcement.clone()),
            lifecycle.clone(),
            enforcement.audit_sink(),
        ));
        Self {
            identity,
            pairing,
            hub,
            m1: Arc::new(HostM1::with_ledger_result_and_lifecycle(
                enforcement.clone(),
                ledger,
                lifecycle.clone(),
            )),
            lifecycle,
            enforcement,
            optional_runtime,
            #[cfg(test)]
            _test_ledger_dir: None,
        }
    }

    /// Host-facing M1 policy/approval enforcement handle shared by sessions.
    pub fn m1(&self) -> &Arc<HostM1> {
        &self.m1
    }

    /// Toggles one existing Optional module at runtime and records the
    /// enable/disable audit event. Returns whether the state changed.
    pub fn set_module_enabled(&self, module: &str, on: bool) -> bool {
        match self
            .optional_runtime
            .set_enabled(module, on, rete_link::enforcement::unix_now())
        {
            Ok(changed) => changed,
            Err(error) => {
                warn!(module, on, "optional module runtime toggle failed: {error}");
                false
            }
        }
    }

    /// Host intake hook: receives and verifies one frozen policy bundle.
    pub fn receive_policy_bundle(
        &self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        enforcement: &PolicyEnforcementRequest<'_>,
        session_id: Option<u64>,
    ) -> ReceiveOutcome {
        self.m1
            .receive_policy_bundle(crypto, context, payload, enforcement, session_id)
    }

    /// Host intake hook: receives one policy bundle from serializable intake
    /// fields (fixture-boundary verification context until onboarding exists).
    pub fn receive_policy_bundle_intake(
        &self,
        intake: &PolicyBundleIntake,
    ) -> Result<PolicyBundleReceipt, HostM1Error> {
        self.m1.receive_policy_bundle_intake(intake)
    }

    /// Host hook: evaluates one module against stored verified bundles.
    pub fn evaluate_policy_decision(
        &self,
        session_id: Option<u64>,
        request: &PolicyEvaluationRequest<'_>,
    ) -> Result<Decision, HostM1Error> {
        self.m1.evaluate_policy_decision(session_id, request)
    }

    /// Host hook: applies an already-verified policy decision.
    pub fn apply_policy_decision(
        &self,
        session_id: Option<u64>,
        module: &str,
        decision: Decision,
        now: Timestamp,
    ) {
        self.m1
            .apply_policy_decision(session_id, module, decision, now);
    }

    /// Host hook: propagates policy TTL or revocation freshness changes.
    pub fn propagate_policy_stale(
        &self,
        session_id: Option<u64>,
        state: StalePolicyState,
        now: Timestamp,
    ) {
        self.m1.propagate_policy_stale(session_id, state, now);
    }

    /// Host intake hook: applies one verified remote approval outcome.
    pub fn apply_approval_outcome(
        &self,
        session_id: Option<u64>,
        module: &str,
        outcome: &RemoteApprovalOutcome,
        now: Timestamp,
    ) -> Option<ApprovalGrantBinding> {
        self.m1
            .apply_approval_outcome(session_id, module, outcome, now)
    }

    /// Host intake hook: applies one verified approval outcome from
    /// serializable intake fields.
    pub fn apply_approval_intake(
        &self,
        intake: &ApprovalOutcomeIntake,
    ) -> Option<ApprovalGrantBinding> {
        self.m1.apply_approval_intake(intake)
    }

    /// Host hook: marks a pending approval denied.
    pub fn apply_approval_denied(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.m1.apply_approval_denied(session_id, module, now);
    }

    /// Host hook: marks a pending approval expired.
    pub fn apply_approval_expired(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.m1.apply_approval_expired(session_id, module, now);
    }

    /// Host hook: consumes an approved grant once through the persistent
    /// host grant ledger.
    pub fn consume_grant(
        &self,
        binding: &ApprovalGrantBinding,
        now: Timestamp,
    ) -> Result<ApprovalGrantOutcome, HostM1Error> {
        self.m1.consume_grant(binding, now)
    }

    /// Host hook: releases an unconsumed tracked grant through the
    /// persistent host grant ledger.
    pub fn release_grant(
        &self,
        request_id: [u8; 16],
        now: Timestamp,
    ) -> Result<CancelVerdict, HostM1Error> {
        self.m1.release_tracked_grant(request_id, now)
    }

    /// Host hook: expires tracked grants at or before `now` through the
    /// persistent host grant ledger.
    pub fn expire_grants(&self, now: Timestamp) -> GrantExpiryReport {
        self.m1.expire_tracked_grants(now)
    }

    /// Host hook: bounded cleanup sweep for expired tracked grants.
    pub fn prune(&self, now: Timestamp) -> GrantExpiryReport {
        self.m1.prune(now)
    }

    /// Host hook: drops session-scoped cached decisions, stale state and
    /// grant tracking when `session_id` ends.
    pub fn end_session(&self, session_id: u64) -> SessionCleanupReport {
        self.m1.end_session(session_id)
    }

    /// Host hook: drops all session-scoped cached state when every session
    /// ends (for example on server-link loss).
    pub fn end_all_sessions(&self) -> SessionCleanupReport {
        self.m1.end_all_sessions()
    }

    /// 本机用户换一个配对码（托盘菜单）：暂停的配对也随之恢复。配对过的控制端不受影响
    pub fn new_pairing_code(&self) {
        self.pairing.new_code();
    }

    /// 忘掉所有配对过的控制端（托盘菜单）：它们下次要重新输入配对码
    pub fn forget_paired(&self) {
        // PRD-3 15.1: forgetting paired controllers kills every terminal they own
        // so re-pairing the same key can never resume an old terminal. Kill first
        // so no resume can slip in between forgetting the keys and killing them.
        super::terminal::kill_all();
        self.pairing.forget();
    }

    /// 更换控制码：配对码也换一个，配对过的控制端全部忘掉
    pub fn reset(&self) {
        self.pairing.reset();
    }

    pub fn set_view_only(&self, on: bool) {
        match config::save_host_view_only(on) {
            Ok(()) => {
                let previous = VIEW_ONLY.send_replace(on);
                if on {
                    // 也结束断线后保留、没有活动会话的终端。
                    super::terminal::kill_all();
                }
                let _ = self
                    .lifecycle
                    .dispatch_toggle("session.view-only", on, previous);
            }
            Err(e) => warn!("can't change view-only access: {e:#}"),
        }
        self.hub
            .send_modify(|s| s.host.view_only = Some(*VIEW_ONLY.borrow()));
    }

    pub fn mode_changed(&self, session_id: u64, view_only: bool) {
        self.hub.send_modify(|s| {
            if let Some(c) = s
                .host
                .controllers
                .iter_mut()
                .find(|c| c.session_id == session_id)
            {
                c.view_only = view_only;
            }
        });
    }

    /// 会话已经通过认证并开始：只显示加密握手中确认过的名称。服务器的 Incoming 不发布到列表。
    pub fn admitted(&self, session_id: u64, ip: std::net::IpAddr, a: &Admitted) {
        let peer = derive_device_id(
            &Ed25519Crypto,
            &rete_module::identity::PublicKey::from_bytes(a.key),
        );
        self.m1.register_session_peer(session_id, peer);
        self.hub.send_modify(|s| {
            s.host.controllers.push(crate::status::Controller {
                session_id,
                peer: rete_proto::signal::Peer {
                    name: a.name.clone(),
                    ip,
                },
                safety: Some(a.safety.clone()),
                terminal: a.mode == rete_proto::handshake::SessionMode::Terminal,
                application: a.mode == rete_proto::handshake::SessionMode::Application,
                extension: matches!(a.mode, rete_proto::handshake::SessionMode::Extension(_)),
                view_only: a.mode == rete_proto::handshake::SessionMode::ViewOnly,
            });
        });
    }
}

impl Gate for DesktopGate {
    fn view_only(&self) -> watch::Receiver<bool> {
        VIEW_ONLY.subscribe()
    }

    fn enforcement(&self) -> Option<Arc<EnforcementHub>> {
        Some(self.enforcement.clone())
    }

    fn identity(&self) -> Identity {
        self.identity.clone()
    }

    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        self.pairing.begin()
    }

    fn limits(&self) -> Option<&Arc<HostLimits>> {
        Some(self.pairing.limits())
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        self.pairing.is_known(key)
    }

    /// 远程终端：本机用户没关掉就提供（见 `host::terminal`）
    fn terminal(&self) -> bool {
        // Coarse capability reports compile/platform support only. PRD-3 15.1
        // treats the legacy `remote_terminal` setting as a host local policy
        // decided at the detailed stage (`module_decision`), not a coarse
        // handshake refusal.
        super::terminal::supported()
    }

    /// Host decisions for session snapshots: the migrated `remote_terminal`
    /// local policy takes precedence for terminal when disabled (org allow
    /// cannot override local false); otherwise the verified M1 decision applies.
    fn module_decision(&self, session_id: u64, module: &str) -> Decision {
        if module == "terminal" && super::terminal::supported() && !super::terminal::allowed() {
            return Decision::deny(ReasonCode::PolicyDenied);
        }
        if module == "display.privacy"
            && self
                .hub
                .borrow()
                .host
                .privacy_settings
                .as_ref()
                .and_then(|settings| settings.policy)
                .is_some_and(|policy| policy == config::PrivacyPolicy::Disabled)
        {
            return Decision::deny(ReasonCode::DisabledLocal);
        }
        if let Some(decision) = self.optional_runtime.decision_override(module) {
            return decision;
        }
        self.m1.module_decision(session_id, module)
    }

    fn extension(&self) -> bool {
        super::virtual_display::available()
    }

    #[cfg(windows)]
    fn application(&self) -> bool {
        super::capture::window::supported()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rete_link::host::pairing::MAX_FAILURES;
    use rete_module::reason::ReasonCode;

    /// 名额被占满时，真的握手也被拒绝，控制端不会出现在托盘的列表里；名额放掉之后暂停配对，托盘里看得到
    #[tokio::test]
    async fn reserved_pairing_budget_rejects_a_real_handshake_without_publishing_a_controller() {
        use rete_link::secure::{
            InitiatorParams, ResponderParams, controller_intro, initiate, respond,
        };
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub.clone());
        let reserved: Vec<_> = (0..MAX_FAILURES)
            .map(|_| gate.begin_pairing().unwrap())
            .collect();
        let code = reserved[0].code().to_string();
        assert_eq!(hub.borrow().host.pairing.as_deref(), Some(code.as_str()));
        let me = Identity::generate();
        let intro = controller_intro(
            "unverified",
            "test",
            Default::default(),
            false,
            Vec::new(),
            false,
        );
        let (a, b) = tokio::io::duplex(65536);
        let (mut ar, mut aw) = tokio::io::split(a);
        let (br, mut bw) = tokio::io::split(b);
        let (initiator, init) = initiate(InitiatorParams {
            code: 123456,
            me: &me,
            host_key: None,
            pairing: Some(&code),
            intro: &intro,
        })
        .unwrap();
        let (controller, host) = tokio::join!(
            initiator.finish(&mut ar, &mut aw),
            respond(
                &init,
                &mut bw,
                async { Ok(br) },
                ResponderParams {
                    code: 123456,
                    gate: &*gate
                }
            ),
        );
        let error = controller
            .err()
            .expect("a sixth concurrent attempt must be refused");
        assert_eq!(
            error.downcast_ref::<rete_link::Problem>(),
            Some(&rete_link::Problem::PairingUnavailable)
        );
        assert!(host.is_err());
        assert!(hub.borrow().host.controllers.is_empty());
        drop(reserved);
        assert!(hub.borrow().host.pairing_locked);
        gate.new_pairing_code();
        assert!(!hub.borrow().host.pairing_locked);
        assert_ne!(hub.borrow().host.pairing.as_deref(), Some(code.as_str()));
    }

    /// 托盘里的配对过几个跟着变；更换控制码时全部忘掉
    #[test]
    fn the_tray_follows_the_pairing_state() {
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub.clone());
        let key = *Identity::generate().public();
        assert!(gate.begin_pairing().unwrap().complete(key, "PC"));
        assert!(gate.is_known(&key));
        assert_eq!(hub.borrow().host.paired, 1);
        gate.reset();
        assert!(!gate.is_known(&key));
        assert_eq!(hub.borrow().host.paired, 0);
    }

    struct TestDir(std::path::PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            use std::time::{SystemTime, UNIX_EPOCH};
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "rete-gate-audit-{label}-{}-{nanos}-{}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn denied_supervisor(
        enforcement: &Arc<EnforcementHub>,
        session_id: u64,
    ) -> Vec<rete_link::enforcement::SubsessionTermination> {
        use rete_link::enforcement::{ModuleKey, SnapshotSupervisor};
        use rete_module::constraints::Constraints;
        use rete_module::decision::Decision;
        let sink = enforcement.audit_sink().expect("audit sink wired");
        let mut supervisor = SnapshotSupervisor::new(session_id, Some(sink));
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::unconstrained()),
            10,
        );
        supervisor.local_runtime_disabled("terminal", 20)
    }

    #[test]
    fn enforcement_audit_sink_persists_records_at_injected_path() {
        let dir = TestDir::new("persist");
        let audit_path = dir.0.join("audit.log");
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(&audit_path),
            &audit_path,
        );
        let enforcement = gate.enforcement().expect("gate exposes enforcement");

        let terminations = denied_supervisor(&enforcement, 41);
        assert_eq!(terminations.len(), 1);
        assert_eq!(terminations[0].audit_error, None);

        let bytes = std::fs::read(&audit_path).unwrap();
        let verification = rete_audit::verify_bytes(&bytes);
        assert!(verification.valid, "{:?}", verification.failures);
        assert_eq!(verification.complete_frames, 1);
        assert_eq!(verification.last_reason, ReasonCode::DisabledLocal.as_u8());
    }

    #[test]
    fn enforcement_audit_failure_propagates_as_fail_closed() {
        let dir = TestDir::new("failure");
        let blocker = dir.0.join("blocker");
        std::fs::write(&blocker, b"not a directory").unwrap();
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(blocker.join("audit.log")),
            blocker.join("audit.log"),
        );
        let enforcement = gate.enforcement().expect("gate exposes enforcement");

        let terminations = denied_supervisor(&enforcement, 42);
        assert_eq!(terminations.len(), 1);
        assert!(terminations[0].audit_error.is_some());
        assert_eq!(terminations[0].refusal_reason, ReasonCode::AuditUnavailable);
    }

    #[test]
    fn gate_startup_opens_persistent_ledger_and_corrupt_ledger_fails_closed() {
        #[cfg(not(feature = "test-no-terminal"))]
        let _terminal = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());

        use super::super::m1::GrantBindingIntake;

        let dir = TestDir::new("ledger-startup");
        let audit_path = dir.0.join("audit.log");
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(&audit_path),
            &audit_path,
        );
        let grants_path = rete_audit::grant_ledger_path(&audit_path);
        assert!(
            grants_path.exists(),
            "startup must open grants.log beside audit.log"
        );
        assert!(gate.m1().ledger_available());

        let binding = GrantBindingIntake {
            request_id: [0x21; 16],
            org_id: [0x01; 16],
            session_nonce: [0x02; 16],
            module: "terminal".to_owned(),
            params_hash: [0x03; 32],
            peer_key_hash: [0x04; 32],
            expires_at: 500,
        };
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(7),
            grant: binding.clone(),
            now: 100,
        };
        assert!(gate.apply_approval_intake(&intake).is_some());
        let consumed = gate
            .consume_grant(&binding.clone().into(), 101)
            .expect("available ledger consumes fresh grant");
        assert!(consumed.permitted());
        drop(gate);

        // Reloading the gate restores the persisted single-use ledger.
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(&audit_path),
            &audit_path,
        );
        assert!(gate.m1().ledger_available());
        assert!(gate.apply_approval_intake(&intake).is_some());
        let replay = gate
            .consume_grant(&binding.clone().into(), 102)
            .expect("ledger reports replay verdict");
        assert_eq!(
            replay,
            ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 101 }
        );
        assert_eq!(
            gate.module_decision(7, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
        drop(gate);

        // A corrupt persisted ledger fails closed at gate startup.
        let corrupt_dir = TestDir::new("ledger-corrupt");
        let corrupt_audit = corrupt_dir.0.join("audit.log");
        let corrupt_grants = rete_audit::grant_ledger_path(&corrupt_audit);
        std::fs::write(&corrupt_grants, b"\x00\x00\x00\x05garbage").unwrap();
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(&corrupt_audit),
            &corrupt_audit,
        );
        assert!(!gate.m1().ledger_available());
        let next_binding = GrantBindingIntake {
            request_id: [0x22; 16],
            ..binding
        };
        let next_intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(8),
            grant: next_binding.clone(),
            now: 100,
        };
        assert!(gate.apply_approval_intake(&next_intake).is_none());
        assert_eq!(
            gate.module_decision(8, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
        let error = gate
            .consume_grant(&next_binding.into(), 101)
            .expect_err("unavailable ledger must fail closed");
        assert!(matches!(
            error,
            super::super::m1::HostM1Error::LedgerUnavailable(_)
        ));
        let report = gate.expire_grants(1_000);
        assert!(report.expired.is_empty());
    }

    /// Tests that mutate the process-wide terminal host or toggle share this lock.
    #[cfg(not(feature = "test-no-terminal"))]
    static TERMINAL_STATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// PRD-3 15.1: the legacy `remote_terminal` setting is a host local policy
    /// decision with refusal reason `policy_denied`. The coarse terminal
    /// capability stays available so the wire refusal format is unchanged.
    #[cfg(not(feature = "test-no-terminal"))]
    #[test]
    fn local_remote_terminal_policy_denies_terminal_with_policy_denied_reason() {
        let _lock = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());
        struct Restore(bool);
        impl Drop for Restore {
            fn drop(&mut self) {
                super::super::terminal::set_allowed(self.0);
            }
        }
        let previous = super::super::terminal::allowed();
        let _restore = Restore(previous);
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub);

        super::super::terminal::set_allowed(true);
        assert!(gate.terminal());
        assert!(matches!(
            gate.module_decision(1, "terminal"),
            Decision::Allow { .. }
        ));
        assert!(matches!(
            gate.module_decision(1, "media.mic"),
            Decision::Allow { .. }
        ));

        super::super::terminal::set_allowed(false);
        assert!(
            gate.terminal(),
            "local policy denial must not become a coarse handshake refusal"
        );
        assert_eq!(
            gate.module_decision(1, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert!(matches!(
            gate.module_decision(1, "media.mic"),
            Decision::Allow { .. }
        ));
    }

    /// PRD-3 15.1: forgetting paired controllers kills their terminals so
    /// re-pairing the same controller key cannot resume an old terminal.
    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn forgetting_paired_controllers_kills_terminals_and_forbids_resume() {
        use rete_link::host::queue;
        use rete_link::host::{Pty, PtyControl, Shells, SpawnError, TermHost};
        use rete_proto::framing;
        use rete_proto::session::HostMsg;
        use rete_proto::terminal::{Resume, TermEvent, TermRequest, TermSize};
        use std::sync::atomic::{AtomicBool, Ordering};

        let _lock = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());

        struct FakeControl {
            killed: Arc<AtomicBool>,
            exited: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        }
        impl PtyControl for FakeControl {
            fn resize(&self, _: TermSize) -> std::io::Result<()> {
                Ok(())
            }
            fn wait(&self) -> Option<i32> {
                let (lock, cvar) = &*self.exited;
                let mut done = lock.lock().unwrap();
                while !*done {
                    done = cvar.wait(done).unwrap();
                }
                Some(0)
            }
            fn kill(&self) {
                self.killed.store(true, Ordering::SeqCst);
                let (lock, cvar) = &*self.exited;
                *lock.lock().unwrap() = true;
                cvar.notify_all();
            }
        }
        #[derive(Default)]
        struct FakeShells {
            killed: Arc<AtomicBool>,
        }
        impl Shells for FakeShells {
            fn spawn(&self, _: TermSize) -> Result<Pty, SpawnError> {
                Ok(Pty {
                    reader: Box::new(std::io::empty()),
                    writer: Box::new(std::io::sink()),
                    control: Arc::new(FakeControl {
                        killed: self.killed.clone(),
                        exited: Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new())),
                    }),
                })
            }
        }

        async fn until(
            rx: &mut queue::LaneReceiver,
            f: impl Fn(&TermEvent) -> bool,
        ) -> Vec<TermEvent> {
            let mut all = Vec::new();
            for _ in 0..500 {
                while let Some(frame) = rx.try_recv() {
                    if let Ok(HostMsg::Terminal(Some(event))) =
                        framing::decode_known(&frame[framing::PREFIX..])
                    {
                        all.push(event);
                    }
                }
                if all.iter().any(&f) {
                    return all;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            panic!("didn't get the expected terminal event: {all:?}");
        }

        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub);
        let key = *Identity::generate().public();
        assert!(gate.begin_pairing().unwrap().complete(key, "PC"));

        let shells = Arc::new(FakeShells::default());
        let killed = shells.killed.clone();
        let host = TermHost::new(shells);
        let _seam = super::super::terminal::TestHostGuard::install(host.clone());

        let (out, mut rx, _bulk) = queue::channel();
        let mut terms = host.session(key, 1, out);
        terms
            .handle(TermRequest::Open {
                id: 1,
                size: TermSize { cols: 80, rows: 24 },
                resume: None,
            })
            .await;
        let opened = until(&mut rx, |event| matches!(event, TermEvent::Opened { .. })).await;
        let token = opened
            .iter()
            .find_map(|event| match event {
                TermEvent::Opened { token, .. } => Some(*token),
                _ => None,
            })
            .expect("opened event carries a resume token");
        terms.handle(TermRequest::DetachAll).await;
        assert_eq!(host.count(), 1);

        gate.forget_paired();
        assert!(!gate.is_known(&key));
        assert_eq!(host.count(), 0);
        assert!(killed.load(Ordering::SeqCst));

        // Re-pairing the same key cannot resume the forgotten controller's terminal.
        assert!(gate.begin_pairing().unwrap().complete(key, "PC"));
        let (out, mut rx, _bulk) = queue::channel();
        let mut again = host.session(key, 2, out);
        again
            .handle(TermRequest::Open {
                id: 1,
                size: TermSize { cols: 80, rows: 24 },
                resume: Some(Resume { token, offset: 0 }),
            })
            .await;
        let failed = until(&mut rx, |event| matches!(event, TermEvent::Failed { .. })).await;
        assert!(matches!(
            failed[..],
            [TermEvent::Failed {
                id: 1,
                error: rete_proto::terminal::TermError::Expired,
                ..
            }]
        ));
        assert_eq!(host.count(), 0);
    }

    /// Session snapshots freeze the verified M1 decision through the gate;
    /// session-scoped decisions take precedence over host-wide ones.
    #[test]
    fn module_decision_uses_host_m1_verified_decisions() {
        #[cfg(not(feature = "test-no-terminal"))]
        let _terminal = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());

        use rete_module::constraints::Constraints;
        use rete_module::reason::ReasonCode;

        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_for_test(hub);
        assert_eq!(
            gate.module_decision(9, "media.mic"),
            Decision::allow(Constraints::unconstrained())
        );

        gate.m1().apply_policy_decision(
            Some(9),
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            100,
        );
        assert_eq!(
            gate.module_decision(9, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            gate.module_decision(10, "media.mic"),
            Decision::allow(Constraints::unconstrained())
        );

        gate.m1().apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            101,
        );
        assert_eq!(
            gate.module_decision(123, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        gate.m1().apply_policy_decision(
            Some(9),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            102,
        );
        assert_eq!(
            gate.module_decision(9, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(
            gate.module_decision(123, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
    }

    #[test]
    fn gate_consume_grant_applies_pending_allow_transition() {
        #[cfg(not(feature = "test-no-terminal"))]
        let _terminal = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());

        use rete_link::enforcement::EnforcementSignal;
        use rete_module::constraints::Constraints;
        use rete_module::decision::{
            ApprovalRequest, Approver, Decision, ParamsHash, PeerKeyHash,
        };
        use rete_module::identity::OrgId;
        use rete_module::manifest::ModuleId;

        let dir = TestDir::new("gate-consume-pending");
        let audit_path = dir.0.join("audit.log");
        let enforcement = enforcement_with_audit_path(&audit_path);
        let mut signals = enforcement.subscribe();
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(hub, enforcement, &audit_path);
        let session_id = 7;
        let now = 100;
        let pending = Decision::pending_with_constraints(
            ApprovalRequest {
                approver: Approver::OrgAdmin {
                    org_id: OrgId::from_bytes([0xAA; 16]),
                },
                module: ModuleId::new("terminal"),
                peer: PeerKeyHash::zero(),
                params_hash: ParamsHash::zero(),
                expires_at: 160,
            },
            Constraints::read_only(),
        );
        gate.m1()
            .apply_policy_decision(Some(session_id), "terminal", pending, now);
        assert!(signals.try_recv().is_ok(), "pending decision signal");

        let binding = ApprovalGrantBinding {
            request_id: [0x71; 16],
            org_id: [0x01; 16],
            session_nonce: [0x02; 16],
            module: "terminal".to_owned(),
            params_hash: [0x03; 32],
            peer_key_hash: [0x04; 32],
            expires_at: 160,
        };
        gate.m1().track_grant(Some(session_id), binding.clone());
        assert_eq!(
            gate.consume_grant(&binding, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
        assert_eq!(
            signals.try_recv().expect("consume allow signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::allow(Constraints::read_only()),
                now: now + 1,
            }
        );
        assert_eq!(
            gate.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::read_only())
        );
    }

    #[test]
    fn gate_end_session_prunes_session_scoped_m1_state() {
        use rete_module::constraints::Constraints;

        let dir = TestDir::new("gate-end-session");
        let audit_path = dir.0.join("audit.log");
        let hub = crate::status::new_hub();
        let gate = DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement_with_audit_path(&audit_path),
            &audit_path,
        );
        gate.m1().apply_policy_decision(
            Some(7),
            "clipboard.text-image",
            Decision::deny(ReasonCode::PolicyDenied),
            100,
        );
        gate.m1().apply_policy_decision(
            None,
            "media.mic",
            Decision::allow(Constraints::unconstrained()),
            100,
        );
        gate.m1().track_grant(
            Some(7),
            ApprovalGrantBinding {
                request_id: [0x72; 16],
                org_id: [0x01; 16],
                session_nonce: [0x02; 16],
                module: "clipboard.text-image".to_owned(),
                params_hash: [0x03; 32],
                peer_key_hash: [0x04; 32],
                expires_at: 300,
            },
        );

        let report = gate.end_session(7);
        assert_eq!(report.decisions, 1);
        assert_eq!(report.grants, 1);
        assert_eq!(
            gate.module_decision(7, "clipboard.text-image"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(
            gate.module_decision(7, "media.mic"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(gate.end_session(7).total(), 0);

        gate.m1().apply_policy_decision(
            Some(8),
            "clipboard.text-image",
            Decision::deny(ReasonCode::ApprovalDenied),
            101,
        );
        let all = gate.end_all_sessions();
        assert_eq!(all.decisions, 1);
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[test]
    fn terminal_toggle_dispatches_enable_and_disable_hooks_once_per_transition() {
        use rete_module::manifest::{LifecycleHook, ModuleId};

        let _lock = TERMINAL_STATE.lock().unwrap_or_else(|e| e.into_inner());
        struct Restore(bool);
        impl Drop for Restore {
            fn drop(&mut self) {
                super::super::terminal::set_allowed(self.0);
            }
        }
        let previous = super::super::terminal::allowed();
        let _restore = Restore(previous);

        let sink = Arc::new(super::super::lifecycle::RecordingSink::default());
        let manifests = super::super::lifecycle::fixture_manifests(&[(
            "terminal",
            &[LifecycleHook::OnEnable, LifecycleHook::OnDisable],
        )]);
        let dispatcher = Arc::new(super::super::lifecycle::LifecycleDispatcher::new(
            manifests,
            sink.clone(),
        ));

        super::super::terminal::set_allowed_with_lifecycle(true, &dispatcher);
        let _ = sink.take();

        super::super::terminal::set_allowed_with_lifecycle(false, &dispatcher);
        super::super::terminal::set_allowed_with_lifecycle(false, &dispatcher);
        assert_eq!(
            sink.take(),
            vec![rete_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnDisable,
            }]
        );

        super::super::terminal::set_allowed_with_lifecycle(true, &dispatcher);
        super::super::terminal::set_allowed_with_lifecycle(true, &dispatcher);
        assert_eq!(
            sink.take(),
            vec![rete_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnEnable,
            }]
        );
    }

    #[test]
    fn view_only_toggle_dispatches_session_view_only_hooks_once_per_transition() {
        use rete_module::manifest::{LifecycleHook, ModuleId};

        let previous = *super::VIEW_ONLY.borrow();
        struct Restore(bool);
        impl Drop for Restore {
            fn drop(&mut self) {
                super::VIEW_ONLY.send_replace(self.0);
            }
        }
        let _restore = Restore(previous);

        let sink = Arc::new(super::super::lifecycle::RecordingSink::default());
        let manifests = super::super::lifecycle::fixture_manifests(&[(
            "session.view-only",
            &[LifecycleHook::OnEnable, LifecycleHook::OnDisable],
        )]);
        let dispatcher = Arc::new(super::super::lifecycle::LifecycleDispatcher::new(
            manifests,
            sink.clone(),
        ));
        let hub = crate::status::new_hub();
        let gate =
            DesktopGate::load_with_lifecycle(hub, Arc::new(EnforcementHub::new()), dispatcher);

        gate.set_view_only(true);
        let _ = sink.take();

        gate.set_view_only(false);
        gate.set_view_only(false);
        assert_eq!(
            sink.take(),
            vec![rete_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("session.view-only"),
                hook: LifecycleHook::OnDisable,
            }]
        );

        gate.set_view_only(true);
        gate.set_view_only(true);
        assert_eq!(
            sink.take(),
            vec![rete_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("session.view-only"),
                hook: LifecycleHook::OnEnable,
            }]
        );
    }
}
