//! Shared fixtures for remote approval channel tests.

#![allow(dead_code)]

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::fs;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use airhand_approval::{
    AdminCertificate, AdminRevocationList, ApprovalContext, ApprovalDecisionSignature, Clock,
    DecisionValue, DeviceKeySigner, Ed25519Crypto, Ed25519Signer, Endpoint, PollNonceSource,
    PollingResponse, RegistrationPayload, RequestId, Sleeper, TransportError,
};
use airhand_audit::cbor::Encoder;
use airhand_module::identity::{
    AdminApprovalChannel, IdentityCrypto, KeyId, OrgId, OrgPin, PublicKey, Signature,
    derive_key_id, pin_org_key_from_admin_channel,
};

pub struct FixtureKeys {
    pub org: Ed25519Signer,
    pub admin: Ed25519Signer,
    pub host: Ed25519Signer,
    pub other: Ed25519Signer,
    pub org_id: OrgId,
}

impl FixtureKeys {
    pub fn new() -> Self {
        Self {
            org: Ed25519Signer::from_seed([1u8; 32]),
            admin: Ed25519Signer::from_seed([2u8; 32]),
            host: Ed25519Signer::from_seed([3u8; 32]),
            other: Ed25519Signer::from_seed([4u8; 32]),
            org_id: OrgId::from_bytes([0xAA; 16]),
        }
    }

    pub fn pin(&self) -> OrgPin {
        let channel = FixtureAdminChannel {
            approved: Some((self.org_id, self.org.public_key())),
        };
        pin_org_key_from_admin_channel(&Ed25519Crypto, &channel).unwrap()
    }
}

struct FixtureAdminChannel {
    approved: Option<(OrgId, PublicKey)>,
}

impl AdminApprovalChannel for FixtureAdminChannel {
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
        self.approved
    }
}

pub fn terminal_params(cols: u16, rows: u16, terminal_id: u32) -> Vec<u8> {
    let mut encoder = Encoder::new();
    encoder.map(3);
    encoder.text("cols");
    encoder.uint(u64::from(cols));
    encoder.text("rows");
    encoder.uint(u64::from(rows));
    encoder.text("terminal_id");
    encoder.uint(u64::from(terminal_id));
    encoder.into_bytes()
}

pub fn sample_context(keys: &FixtureKeys, expires_at: u64) -> ApprovalContext {
    let extension_id =
        airhand_module::manifest::catalog::extension_id("terminal").unwrap_or(0x1000);
    ApprovalContext::new(
        &Ed25519Crypto,
        RequestId::from_bytes([0x11; 16]),
        keys.org_id,
        &keys.host.public_key(),
        [0x22; 16],
        extension_id,
        terminal_params(80, 24, 1),
        expires_at,
        "terminal",
        [0x33; 32],
    )
    .unwrap()
}

pub fn build_certificate(
    org_id: OrgId,
    admin_public_key: PublicKey,
    expires_at: u64,
    signer: &Ed25519Signer,
) -> AdminCertificate {
    let key_id = derive_key_id(&Ed25519Crypto, &admin_public_key);
    build_certificate_with_key_id(org_id, key_id, admin_public_key, expires_at, signer)
}

pub fn build_certificate_with_key_id(
    org_id: OrgId,
    approver_key_id: KeyId,
    admin_public_key: PublicKey,
    expires_at: u64,
    signer: &Ed25519Signer,
) -> AdminCertificate {
    let unsigned = AdminCertificate::new(
        org_id,
        approver_key_id,
        admin_public_key,
        expires_at,
        Signature::from_bytes([0u8; 64]),
    );
    let input = unsigned.signing_input().unwrap();
    let signature = signer.sign_message(&input);
    AdminCertificate::new(
        org_id,
        approver_key_id,
        admin_public_key,
        expires_at,
        signature,
    )
}

pub fn signed_certificate(keys: &FixtureKeys, expires_at: u64) -> AdminCertificate {
    build_certificate(keys.org_id, keys.admin.public_key(), expires_at, &keys.org)
}

pub fn build_revocation(
    issued_at: u64,
    version: u64,
    entries: Vec<KeyId>,
    signer: &Ed25519Signer,
) -> AdminRevocationList {
    let unsigned = AdminRevocationList::new(
        issued_at,
        version,
        entries.clone(),
        Signature::from_bytes([0u8; 64]),
    );
    let input = unsigned.signing_input().unwrap();
    let signature = signer.sign_message(&input);
    AdminRevocationList::new(issued_at, version, entries, signature)
}

pub fn signed_revocation(keys: &FixtureKeys, issued_at: u64, version: u64) -> AdminRevocationList {
    build_revocation(issued_at, version, Vec::new(), &keys.org)
}

pub fn build_decision(
    context: &ApprovalContext,
    decision: DecisionValue,
    approver_key_id: KeyId,
    signer: &Ed25519Signer,
) -> ApprovalDecisionSignature {
    let unsigned =
        ApprovalDecisionSignature::new(decision, approver_key_id, Signature::from_bytes([0u8; 64]));
    let input = unsigned.signing_input(context).unwrap();
    let signature = signer.sign_message(&input);
    ApprovalDecisionSignature::new(decision, approver_key_id, signature)
}

pub fn signed_decision(
    keys: &FixtureKeys,
    context: &ApprovalContext,
    decision: DecisionValue,
    certificate: &AdminCertificate,
) -> ApprovalDecisionSignature {
    build_decision(
        context,
        decision,
        *certificate.approver_key_id(),
        &keys.admin,
    )
}

pub fn response_bytes(
    decision: Option<ApprovalDecisionSignature>,
    certificate: AdminCertificate,
    revocation: AdminRevocationList,
) -> Vec<u8> {
    PollingResponse::new(decision, certificate, revocation)
        .to_cbor()
        .unwrap()
}

pub fn registration_payload(transport: &FixtureTransport) -> RegistrationPayload {
    RegistrationPayload::from_cbor(&transport.registrations[0]).unwrap()
}

pub struct SequentialNonces {
    next: u8,
}

impl SequentialNonces {
    pub fn new(start: u8) -> Self {
        Self { next: start }
    }
}

impl PollNonceSource for SequentialNonces {
    fn next_nonce(&mut self) -> [u8; 16] {
        let value = self.next;
        self.next = self.next.wrapping_add(1);
        let mut nonce = [0u8; 16];
        nonce[0] = value;
        nonce[15] = 0xA5;
        nonce
    }
}

#[derive(Clone)]
pub struct FakeClock {
    now: Rc<Cell<u64>>,
}

impl Clock for FakeClock {
    fn now_unix(&self) -> u64 {
        self.now.get()
    }
}

pub struct FakeSleeper {
    now: Rc<Cell<u64>>,
    pub sleeps: RefCell<Vec<u64>>,
}

impl Sleeper for FakeSleeper {
    fn sleep_secs(&mut self, seconds: u64) {
        self.sleeps.borrow_mut().push(seconds);
        let current = self.now.get();
        self.now.set(current + seconds);
    }
}

#[derive(Clone)]
pub struct SharedTime {
    now: Rc<Cell<u64>>,
}

impl SharedTime {
    pub fn new(start: u64) -> Self {
        Self {
            now: Rc::new(Cell::new(start)),
        }
    }

    pub fn clock(&self) -> FakeClock {
        FakeClock {
            now: Rc::clone(&self.now),
        }
    }

    pub fn sleeper(&self) -> FakeSleeper {
        FakeSleeper {
            now: Rc::clone(&self.now),
            sleeps: RefCell::new(Vec::new()),
        }
    }

    pub fn set(&self, value: u64) {
        self.now.set(value);
    }

    pub fn get(&self) -> u64 {
        self.now.get()
    }
}

pub enum PollPlan {
    Queue(VecDeque<Result<Vec<u8>, TransportError>>),
    Repeat(Result<Vec<u8>, TransportError>),
}

pub struct FixtureTransport {
    pub endpoint_log: Vec<Endpoint>,
    pub registrations: Vec<Vec<u8>>,
    pub polls: Vec<Vec<u8>>,
    pub plan: PollPlan,
    pub register_error: Option<TransportError>,
    pub shared_time: Option<SharedTime>,
    pub poll_advance_secs: u64,
}

impl FixtureTransport {
    pub fn queued(responses: Vec<Result<Vec<u8>, TransportError>>) -> Self {
        Self {
            endpoint_log: Vec::new(),
            registrations: Vec::new(),
            polls: Vec::new(),
            plan: PollPlan::Queue(responses.into_iter().collect()),
            register_error: None,
            shared_time: None,
            poll_advance_secs: 0,
        }
    }

    pub fn repeating(response: Result<Vec<u8>, TransportError>) -> Self {
        Self {
            endpoint_log: Vec::new(),
            registrations: Vec::new(),
            polls: Vec::new(),
            plan: PollPlan::Repeat(response),
            register_error: None,
            shared_time: None,
            poll_advance_secs: 0,
        }
    }

    pub fn with_register_error(mut self, error: TransportError) -> Self {
        self.register_error = Some(error);
        self
    }

    pub fn with_poll_clock(mut self, time: SharedTime, advance_secs: u64) -> Self {
        self.shared_time = Some(time);
        self.poll_advance_secs = advance_secs;
        self
    }
}

impl airhand_approval::ApprovalTransport for FixtureTransport {
    fn register(
        &mut self,
        endpoint: &Endpoint,
        registration_payload: &[u8],
    ) -> Result<(), TransportError> {
        self.endpoint_log.push(endpoint.clone());
        self.registrations.push(registration_payload.to_vec());
        if let Some(error) = &self.register_error {
            return Err(error.clone());
        }
        Ok(())
    }

    fn poll(
        &mut self,
        endpoint: &Endpoint,
        poll_auth_payload: &[u8],
    ) -> Result<Vec<u8>, TransportError> {
        self.endpoint_log.push(endpoint.clone());
        self.polls.push(poll_auth_payload.to_vec());
        if let Some(time) = &self.shared_time {
            if self.poll_advance_secs > 0 {
                time.set(time.get() + self.poll_advance_secs);
            }
        }
        match &mut self.plan {
            PollPlan::Queue(queue) => queue
                .pop_front()
                .unwrap_or_else(|| Err(TransportError::unavailable("fixture queue exhausted"))),
            PollPlan::Repeat(response) => response.clone(),
        }
    }
}

pub fn assert_signed_by_host(payload: &[u8], keys: &FixtureKeys) {
    let registration = RegistrationPayload::from_cbor(payload).unwrap();
    registration
        .verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 0)
        .unwrap();
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sequence = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "airhand-approval-test-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    pub fn audit_log(&self) -> PathBuf {
        self.path.join("audit.log")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn signer_public(signer: &Ed25519Signer) -> PublicKey {
    signer.public_key()
}

pub fn host_key_hash(keys: &FixtureKeys) -> [u8; 32] {
    Ed25519Crypto.sha256(keys.host.public_key().as_bytes())
}

pub fn key_id(public_key: &PublicKey) -> KeyId {
    derive_key_id(&Ed25519Crypto, public_key)
}

pub fn sign_with(signer: &Ed25519Signer, message: &[u8]) -> Signature {
    signer.sign(message).unwrap()
}

pub fn pin_for(org_id: OrgId, org_public_key: PublicKey) -> OrgPin {
    let channel = FixtureAdminChannel {
        approved: Some((org_id, org_public_key)),
    };
    pin_org_key_from_admin_channel(&Ed25519Crypto, &channel).unwrap()
}

pub fn resign_with_domain(
    signing_input: &[u8],
    wrong_domain: &str,
    signer: &Ed25519Signer,
) -> Signature {
    let body_start = signing_input
        .iter()
        .position(|byte| *byte == 0)
        .expect("signing input has domain separator")
        + 5;
    let body = &signing_input[body_start..];
    let mut input = Vec::new();
    input.extend_from_slice(wrong_domain.as_bytes());
    input.push(0);
    input.extend_from_slice(&(body.len() as u32).to_be_bytes());
    input.extend_from_slice(body);
    signer.sign_message(&input)
}
