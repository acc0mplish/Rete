#![cfg(all(
    feature = "vault-bitwarden",
    any(feature = "profile-full", feature = "profile-controller")
))]

#[cfg(feature = "profile-full")]
use std::collections::HashSet;
#[cfg(feature = "profile-full")]
use std::sync::Mutex;

use rete_link::secure::{self, Identity, InitiatorParams};
#[cfg(feature = "profile-full")]
use rete_link::secure::{Admission, Gate, PairingAttempt, ResponderParams};
#[cfg(feature = "profile-full")]
use rete_link::wire::read_frame;
#[cfg(feature = "profile-full")]
use rete_proto::framing;
#[cfg(feature = "profile-full")]
use rete_proto::handshake::Confirm;
use rete_proto::handshake::{ControllerIntro, PublicKey};
use rete_proto::session::{QualitySettings, StreamView};

use super::{
    BitwardenBinding, CredentialProvider, FetchedCredential, Privileges, Provider, ProviderFailure,
    Vault, VaultGate, VaultReference,
};

const CONTROL_CODE: u32 = 123_456;
const PAIRING_PIN: &str = "654321";
const ITEM_ID: &str = "018a92af-913e-4ba4-b33d-1234567890ab";

/// Local fixed synthetic Bitwarden provider; no CLI invocation or live network.
struct FixedProvider {
    credential: Vec<u8>,
}

impl CredentialProvider for FixedProvider {
    fn provider(&self) -> Provider {
        Provider::Bitwarden
    }

    fn fetch(&mut self, _reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        Ok(FetchedCredential {
            bytes: zeroize::Zeroizing::new(self.credential.clone()),
            generation: 1,
        })
    }
}

#[cfg(feature = "profile-full")]
struct TestGate {
    me: Identity,
    pin: &'static str,
    known: Mutex<HashSet<PublicKey>>,
}

#[cfg(feature = "profile-full")]
impl TestGate {
    fn new(pin: &'static str) -> Self {
        Self {
            me: Identity::generate(),
            pin,
            known: Mutex::default(),
        }
    }
}

#[cfg(feature = "profile-full")]
impl Gate for TestGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }

    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        Some(Box::new(TestAttempt {
            gate: self,
            pin: self.pin.to_string(),
        }))
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        self.known.lock().unwrap().contains(key)
    }
}

#[cfg(feature = "profile-full")]
struct TestAttempt<'a> {
    gate: &'a TestGate,
    pin: String,
}

#[cfg(feature = "profile-full")]
impl PairingAttempt for TestAttempt<'_> {
    fn code(&self) -> &str {
        &self.pin
    }

    fn complete(self: Box<Self>, key: PublicKey, _name: &str) -> bool {
        self.gate.known.lock().unwrap().insert(key)
    }

    fn cancel(self: Box<Self>) {}
}

#[cfg(feature = "profile-full")]
type Pipe = (
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
);

#[cfg(feature = "profile-full")]
fn pipes() -> (Pipe, Pipe) {
    let (a, b) = tokio::io::duplex(1 << 20);
    (tokio::io::split(a), tokio::io::split(b))
}

fn binding() -> BitwardenBinding {
    BitwardenBinding::new(ITEM_ID).expect("valid synthetic Bitwarden binding")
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

fn vault_with(credential: &[u8]) -> Vault {
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(FixedProvider {
        credential: credential.to_vec(),
    }));
    vault
}

fn grant_pairing_consumer(vault: &mut Vault, binding: &BitwardenBinding, code: u32) {
    let consumer = BitwardenBinding::pairing_consumer(code).expect("synthetic pairing consumer");
    vault.grant(&consumer, binding.reference().clone(), Privileges::READ);
}

fn authorized_vault(binding: &BitwardenBinding) -> Vault {
    let mut vault = vault_with(PAIRING_PIN.as_bytes());
    grant_pairing_consumer(&mut vault, binding, CONTROL_CODE);
    vault
}

fn rejected(binding: &BitwardenBinding, vault: &mut Vault, params: InitiatorParams<'_>) -> bool {
    binding.initiate_pairing(vault, params).is_err()
}

#[cfg(feature = "profile-full")]
#[tokio::test]
async fn authorized_pairing_completes_and_host_receives_confirm() {
    let binding = binding();
    assert_eq!(binding.reference().provider(), Provider::Bitwarden);
    let mut vault = authorized_vault(&binding);
    let controller = Identity::generate();
    let intro = intro();
    let gate = TestGate::new(PAIRING_PIN);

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
async fn pairing_refuses_wrong_device_grant() {
    let binding = binding();
    let mut vault = vault_with(PAIRING_PIN.as_bytes());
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
async fn pairing_refuses_invalid_pin_format() {
    let binding = binding();
    for credential in [&b"12ab"[..], b"12345", b"1234567", b"12345a"] {
        let mut vault = vault_with(credential);
        grant_pairing_consumer(&mut vault, &binding, CONTROL_CODE);
        let controller = Identity::generate();
        let intro = intro();
        assert!(rejected(
            &binding,
            &mut vault,
            params(&controller, None, None, &intro)
        ));
    }
}

#[tokio::test]
async fn pairing_refuses_manual_pairing_code_fallback() {
    let binding = binding();
    let mut vault = authorized_vault(&binding);
    let controller = Identity::generate();
    let intro = intro();
    assert!(rejected(
        &binding,
        &mut vault,
        params(&controller, None, Some(PAIRING_PIN), &intro),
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
