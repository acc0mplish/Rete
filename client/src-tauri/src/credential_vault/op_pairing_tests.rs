#![cfg(feature = "profile-full")]

use std::collections::HashSet;
use std::sync::Mutex;

use rete_link::secure::{
    self, Admission, Gate, Identity, InitiatorParams, PairingAttempt, ResponderParams,
};
use rete_link::wire::read_frame;
use rete_proto::framing;
use rete_proto::handshake::{Confirm, ControllerIntro, PublicKey};
use rete_proto::session::{QualitySettings, StreamView};

use super::{
    CredentialProvider, FetchedCredential, OnePasswordBinding, Privileges, Provider,
    ProviderFailure, Vault, VaultGate, VaultReference,
};

const CONTROL_CODE: u32 = 123_456;
const PAIRING_CODE: &str = "654321";

/// Local fixed synthetic 1Password provider; no real account or `op` invocation.
struct FixedProvider {
    credential: Vec<u8>,
}

impl CredentialProvider for FixedProvider {
    fn provider(&self) -> Provider {
        Provider::OnePassword
    }

    fn fetch(&mut self, _reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        Ok(FetchedCredential {
            bytes: zeroize::Zeroizing::new(self.credential.clone()),
            generation: 1,
        })
    }
}

struct TestGate {
    me: Identity,
    code: &'static str,
    known: Mutex<HashSet<PublicKey>>,
}

impl TestGate {
    fn new(code: &'static str) -> Self {
        Self {
            me: Identity::generate(),
            code,
            known: Mutex::default(),
        }
    }
}

impl Gate for TestGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }

    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        Some(Box::new(TestAttempt {
            gate: self,
            code: self.code.to_string(),
        }))
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        self.known.lock().unwrap().contains(key)
    }
}

struct TestAttempt<'a> {
    gate: &'a TestGate,
    code: String,
}

impl PairingAttempt for TestAttempt<'_> {
    fn code(&self) -> &str {
        &self.code
    }

    fn complete(self: Box<Self>, key: PublicKey, _name: &str) -> bool {
        self.gate.known.lock().unwrap().insert(key)
    }

    fn cancel(self: Box<Self>) {}
}

type Pipe = (
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
);

fn pipes() -> (Pipe, Pipe) {
    let (a, b) = tokio::io::duplex(1 << 20);
    (tokio::io::split(a), tokio::io::split(b))
}

fn binding() -> OnePasswordBinding {
    OnePasswordBinding::new(&"a".repeat(26), &"b".repeat(26)).expect("valid synthetic binding")
}

fn intro() -> ControllerIntro {
    let settings = QualitySettings {
        fps: 60,
        ..QualitySettings::default()
    };
    secure::controller_intro(
        "ctl",
        "test",
        settings,
        true,
        vec![StreamView::display(1)],
        false,
    )
}

fn params<'a>(
    me: &'a Identity,
    host_key: Option<PublicKey>,
    pairing: Option<&'a str>,
    intro: &'a ControllerIntro,
) -> InitiatorParams<'a> {
    InitiatorParams {
        code: CONTROL_CODE,
        me,
        host_key,
        pairing,
        intro,
    }
}

fn vault_with(binding: &OnePasswordBinding, credential: &[u8]) -> Vault {
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(FixedProvider {
        credential: credential.to_vec(),
    }));
    let _ = binding.reference();
    vault
}

fn grant_pairing_consumer(vault: &mut Vault, binding: &OnePasswordBinding, code: u32) {
    let consumer = OnePasswordBinding::pairing_consumer(code).expect("synthetic pairing consumer");
    vault.grant(&consumer, binding.reference().clone(), Privileges::READ);
}

fn authorized_vault(binding: &OnePasswordBinding) -> Vault {
    let mut vault = vault_with(binding, PAIRING_CODE.as_bytes());
    grant_pairing_consumer(&mut vault, binding, CONTROL_CODE);
    vault
}

fn rejected(binding: &OnePasswordBinding, vault: &mut Vault, params: InitiatorParams<'_>) -> bool {
    binding.initiate_pairing(vault, params).is_err()
}

#[tokio::test]
async fn authorized_pairing_completes_and_host_receives_confirm() {
    let binding = binding();
    let mut vault = authorized_vault(&binding);
    let controller = Identity::generate();
    let intro = intro();
    let gate = TestGate::new(PAIRING_CODE);

    let (initiator, init) = binding
        .initiate_pairing(&mut vault, params(&controller, None, None, &intro))
        .expect("authorized pairing must start");

    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let controller_side = async move {
        initiator
            .finish(&mut cr, &mut cw)
            .await
            .expect("controller completes pairing")
    };
    let gate_ref = &gate;
    let host_side = async move {
        let (mut responded, _) = secure::respond(
            &init,
            &mut hw,
            async { Ok(&mut hr) },
            ResponderParams {
                code: CONTROL_CODE,
                gate: gate_ref,
            },
        )
        .await
        .expect("host authorizes pairing");
        let mut buf = Vec::new();
        read_frame(&mut hr, 1 << 16, &mut buf)
            .await
            .expect("host receives confirm frame");
        responded
            .opener
            .open(&mut buf)
            .expect("host opens confirm frame");
        let _: Confirm = framing::decode_known(&buf).expect("host decodes confirm");
        responded
    };

    let (initiated, responded) = tokio::join!(controller_side, host_side);

    assert_eq!(initiated.secured.peer, *gate.identity().public());
    assert_eq!(responded.secured.peer, *controller.public());
    assert!(matches!(responded.admission, Admission::Paired));
    assert!(gate.is_known(controller.public()));
}

#[tokio::test]
async fn pairing_refuses_caller_supplied_pairing_code() {
    let binding = binding();
    let mut vault = authorized_vault(&binding);
    let controller = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, None, Some(PAIRING_CODE), &intro),
    ));
}

#[tokio::test]
async fn pairing_refuses_preexisting_host_pin() {
    let binding = binding();
    let mut vault = authorized_vault(&binding);
    let controller = Identity::generate();
    let host = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, Some(*host.public()), None, &intro),
    ));
}

#[tokio::test]
async fn pairing_refuses_missing_grant() {
    let binding = binding();
    let mut vault = vault_with(&binding, PAIRING_CODE.as_bytes());
    let controller = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, None, None, &intro),
    ));
}

#[tokio::test]
async fn pairing_refuses_grant_for_another_device() {
    let binding = binding();
    let mut vault = vault_with(&binding, PAIRING_CODE.as_bytes());
    grant_pairing_consumer(&mut vault, &binding, CONTROL_CODE + 1);
    let controller = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, None, None, &intro),
    ));
}

#[tokio::test]
async fn pairing_refuses_invalid_credential_format() {
    let binding = binding();
    let mut vault = vault_with(&binding, b"12ab");
    grant_pairing_consumer(&mut vault, &binding, CONTROL_CODE);
    let controller = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, None, None, &intro),
    ));
}
