//! E-06 key-injection / bundle-corpus format tests and conversion of the
//! E-05 frozen tables into E-06 fixture cases.

mod common;

use std::collections::BTreeMap;

use common::{fixture_sign, org_a, sha256};
use rete_module::identity::{
    DeviceId, IdentityCrypto, KeyId, OrgId, PublicKey, Signature, derive_device_id,
};
use rete_module::manifest::ReadOnlyKind;
use rete_module::policy::{
    ApplyPhase, BundleAction, FIXTURE_INFO_DEVICE, FIXTURE_INFO_ORG, FIXTURE_INFO_SERVER,
    FixtureError, FixtureKeyDerivation, KeyMaterial, LEGACY_FIXTURE_INFO_DEVICE,
    LEGACY_FIXTURE_INFO_ORG, LEGACY_FIXTURE_INFO_SERVER, PolicyBundle, fixture_issuer,
    load_key_material, parse_bundle_corpus, run_bundle_corpus, sign_bundle,
};

// --- Independent test-only HKDF-SHA256 (RFC 5869) ---------------------------

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&sha256(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner_pad = [0x36u8; 64];
    let mut outer_pad = [0x5cu8; 64];
    for index in 0..64 {
        inner_pad[index] ^= block[index];
        outer_pad[index] ^= block[index];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&inner_pad);
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);
    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend_from_slice(&outer_pad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn hkdf_sha256_slice(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let prk = hmac_sha256(salt, ikm);
    let mut data = Vec::with_capacity(info.len() + 1);
    data.extend_from_slice(info);
    data.push(0x01);
    hmac_sha256(&prk, &data)
}

fn hkdf_sha256_32(ikm: &[u8; 32], salt: &[u8; 32], info: &[u8]) -> [u8; 32] {
    hkdf_sha256_slice(ikm, salt, info)
}

fn fixture_public_key(seed: &[u8; 32]) -> PublicKey {
    let mut input = Vec::with_capacity(22 + 32);
    input.extend_from_slice(b"fixture-ed25519-pub:");
    input.extend_from_slice(seed);
    PublicKey::from_bytes(sha256(&input))
}

struct CorpusCrypto;

impl IdentityCrypto for CorpusCrypto {
    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256(input)
    }

    fn verify_ed25519(
        &self,
        public_key: &PublicKey,
        message: &[u8],
        signature: &Signature,
    ) -> bool {
        fixture_sign(public_key, message) == *signature
    }
}

impl FixtureKeyDerivation for CorpusCrypto {
    fn hkdf_sha256_32(&self, ikm: &[u8; 32], salt: &[u8; 32], info: &[u8]) -> [u8; 32] {
        hkdf_sha256_32(ikm, salt, info)
    }

    fn ed25519_public_key(&self, seed: &[u8; 32]) -> PublicKey {
        fixture_public_key(seed)
    }
}

const TEST_SEED: [u8; 32] = [0x42; 32];
const EXPECTED_ORG_SEED: &str = "db4d66fab575d41db235c3757180afa78d666ac5c2ef94007f9673c7ec7ed1bd";
const EXPECTED_SERVER_SEED: &str =
    "368d68ba3a2e554441e86dcc2d3aed9a42ce4d79624dc5cc85fcd24edeba79e5";
const EXPECTED_DEVICE_SEED: &str =
    "8f61039661dcc1492228fc899ab71ea2930129a7088e325b30025ea8c305405e";

fn hex(bytes: &[u8]) -> String {
    common::hex_encode(bytes)
}

// --- Raw canonical CBOR writer for corpus construction ----------------------

fn raw_header(major: u8, value: u64) -> Vec<u8> {
    let prefix = major << 5;
    if value < 24 {
        vec![prefix | value as u8]
    } else if value <= u8::MAX as u64 {
        vec![prefix | 24, value as u8]
    } else if value <= u16::MAX as u64 {
        let mut out = vec![prefix | 25];
        out.extend_from_slice(&(value as u16).to_be_bytes());
        out
    } else if value <= u32::MAX as u64 {
        let mut out = vec![prefix | 26];
        out.extend_from_slice(&(value as u32).to_be_bytes());
        out
    } else {
        let mut out = vec![prefix | 27];
        out.extend_from_slice(&value.to_be_bytes());
        out
    }
}

fn raw_uint(value: u64) -> Vec<u8> {
    raw_header(0, value)
}

fn raw_bool(value: bool) -> Vec<u8> {
    vec![if value { 0xf5 } else { 0xf4 }]
}

fn raw_bytes(value: &[u8]) -> Vec<u8> {
    let mut out = raw_header(2, value.len() as u64);
    out.extend_from_slice(value);
    out
}

fn raw_text(value: &str) -> Vec<u8> {
    let mut out = raw_header(3, value.len() as u64);
    out.extend_from_slice(value.as_bytes());
    out
}

fn raw_array(items: &[Vec<u8>]) -> Vec<u8> {
    let mut out = raw_header(4, items.len() as u64);
    for item in items {
        out.extend_from_slice(item);
    }
    out
}

fn canon_map(mut entries: Vec<(Vec<u8>, Vec<u8>)>) -> Vec<u8> {
    entries.sort_by(|(left, _), (right, _)| {
        left.len()
            .cmp(&right.len())
            .then_with(|| left.as_slice().cmp(right.as_slice()))
    });
    let mut out = raw_header(5, entries.len() as u64);
    for (key, value) in entries {
        out.extend_from_slice(&key);
        out.extend_from_slice(&value);
    }
    out
}

fn text_map(entries: Vec<(&str, Vec<u8>)>) -> Vec<u8> {
    canon_map(
        entries
            .into_iter()
            .map(|(key, value)| (raw_text(key), value))
            .collect(),
    )
}

fn bytes16(value: &[u8]) -> Vec<u8> {
    assert_eq!(value.len(), 16);
    raw_bytes(value)
}

fn bytes16_list(values: &[[u8; 16]]) -> Vec<u8> {
    raw_array(
        &values
            .iter()
            .map(|value| bytes16(value))
            .collect::<Vec<_>>(),
    )
}

// --- Fixture definition -----------------------------------------------------

struct Fixture {
    org_public_key: PublicKey,
    server_public_key: PublicKey,
    device_public_key: PublicKey,
    device_id: DeviceId,
    key_file: Vec<u8>,
}

impl Fixture {
    fn new() -> Self {
        let org_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], FIXTURE_INFO_ORG);
        let server_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], FIXTURE_INFO_SERVER);
        let device_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], FIXTURE_INFO_DEVICE);
        assert_eq!(hex(&org_seed), EXPECTED_ORG_SEED);
        assert_eq!(hex(&server_seed), EXPECTED_SERVER_SEED);
        assert_eq!(hex(&device_seed), EXPECTED_DEVICE_SEED);
        let org_public_key = fixture_public_key(&org_seed);
        let server_public_key = fixture_public_key(&server_seed);
        let device_public_key = fixture_public_key(&device_seed);
        let device_id = derive_device_id(&CorpusCrypto, &device_public_key);
        let key_file = raw_array(&[
            raw_bytes(org_public_key.as_bytes()),
            raw_bytes(server_public_key.as_bytes()),
            raw_bytes(device_public_key.as_bytes()),
            raw_bytes(&TEST_SEED),
        ]);
        Self {
            org_public_key,
            server_public_key,
            device_public_key,
            device_id,
            key_file,
        }
    }

    fn issuer(&self) -> KeyId {
        fixture_issuer(&CorpusCrypto, &self.org_public_key)
    }

    fn org_id(&self) -> OrgId {
        org_a()
    }

    fn device_audience(&self) -> [u8; 16] {
        *self.device_id.as_bytes()
    }

    fn bundle(
        &self,
        audience: [u8; 16],
        version: u64,
        issued: u64,
        expires: u64,
        apply: ApplyPhase,
    ) -> PolicyBundle {
        PolicyBundle::new(
            self.org_id(),
            audience,
            version,
            issued,
            expires,
            self.issuer(),
            apply,
        )
    }

    fn sign(&self, bundle: PolicyBundle) -> PolicyBundle {
        sign_bundle(&bundle, &|input| fixture_sign(&self.org_public_key, input))
    }

    fn bytes(&self, bundle: PolicyBundle) -> Vec<u8> {
        self.sign(bundle).to_cbor()
    }
}

// Fix closure type: sign_bundle expects Fn(&[u8]) -> Signature; fixture_sign
// takes (&PublicKey, &[u8]) tuple style, so helper closure above returns.

// --- State map builder ------------------------------------------------------

struct RevocationSpec {
    synced_at: u64,
    revoked_issuers: Vec<[u8; 16]>,
    revoked_device_keys: Vec<[u8; 16]>,
}

struct CaseState {
    now: u64,
    org_id: OrgId,
    device_id: DeviceId,
    audience: [u8; 16],
    groups: Vec<[u8; 16]>,
    last_version: u64,
    last_versions: Option<BTreeMap<[u8; 16], u64>>,
    payload: Vec<Vec<u8>>,
    stored: Vec<PolicyBundle>,
    module: Option<&'static str>,
    phase: Option<&'static str>,
    local_action: Option<u8>,
    peer_id: Option<[u8; 16]>,
    audit_available: Option<bool>,
    entitlement: Option<&'static str>,
    revocation: Option<RevocationSpec>,
}

impl CaseState {
    fn new(now: u64, org_id: OrgId, device_id: DeviceId) -> Self {
        Self {
            now,
            org_id,
            device_id,
            audience: *device_id.as_bytes(),
            groups: Vec::new(),
            last_version: 0,
            last_versions: None,
            payload: Vec::new(),
            stored: Vec::new(),
            module: None,
            phase: None,
            local_action: None,
            peer_id: None,
            audit_available: None,
            entitlement: None,
            revocation: None,
        }
    }

    fn encode(&self) -> Vec<u8> {
        let mut fields: Vec<(&str, Vec<u8>)> = vec![
            ("now", raw_uint(self.now)),
            ("org_id", bytes16(self.org_id.as_bytes())),
            ("device_id", bytes16(self.device_id.as_bytes())),
            ("audience", bytes16(&self.audience)),
            ("groups", bytes16_list(&self.groups)),
            ("last_version", raw_uint(self.last_version)),
            (
                "payload",
                raw_array(
                    &self
                        .payload
                        .iter()
                        .map(|bytes| raw_bytes(bytes))
                        .collect::<Vec<_>>(),
                ),
            ),
        ];
        if let Some(versions) = &self.last_versions {
            let mut entries = Vec::new();
            for (audience, version) in versions {
                entries.push((bytes16(audience), raw_uint(*version)));
            }
            fields.push(("last_versions", canon_map(entries)));
        }
        if !self.stored.is_empty() {
            fields.push((
                "stored",
                raw_array(
                    &self
                        .stored
                        .iter()
                        .map(|bundle| raw_bytes(&bundle.to_cbor()))
                        .collect::<Vec<_>>(),
                ),
            ));
        }
        if let Some(module) = self.module {
            fields.push(("module", raw_text(module)));
        }
        if let Some(phase) = self.phase {
            fields.push(("phase", raw_text(phase)));
        }
        if let Some(local_action) = self.local_action {
            fields.push(("local_action", raw_uint(u64::from(local_action))));
        }
        if let Some(peer_id) = self.peer_id {
            fields.push(("peer_id", bytes16(&peer_id)));
        }
        if let Some(audit_available) = self.audit_available {
            fields.push(("audit_available", raw_bool(audit_available)));
        }
        if let Some(entitlement) = self.entitlement {
            fields.push(("entitlement", raw_text(entitlement)));
        }
        if let Some(revocation) = &self.revocation {
            let mut entries = vec![("synced_at", raw_uint(revocation.synced_at))];
            if !revocation.revoked_issuers.is_empty() {
                entries.push(("revoked_issuers", bytes16_list(&revocation.revoked_issuers)));
            }
            if !revocation.revoked_device_keys.is_empty() {
                entries.push((
                    "revoked_device_keys",
                    bytes16_list(&revocation.revoked_device_keys),
                ));
            }
            fields.push(("revocation", text_map(entries)));
        }
        text_map(fields)
    }
}

struct Case {
    state: CaseState,
    expected_result: u8,
    expected_reason: u8,
}

impl Case {
    fn new(state: CaseState, expected_result: u8, expected_reason: u8) -> Self {
        Self {
            state,
            expected_result,
            expected_reason,
        }
    }

    fn encode(&self) -> Vec<u8> {
        raw_array(&[
            self.state.encode(),
            raw_uint(u64::from(self.expected_result)),
            raw_uint(u64::from(self.expected_reason)),
        ])
    }
}

fn corpus_bytes(cases: &[Case]) -> Vec<u8> {
    raw_array(&cases.iter().map(Case::encode).collect::<Vec<_>>())
}

const POLICY_DENIED: u8 = 4;
const NO_REASON: u8 = 255;

fn assert_cases_pass(fixture: &Fixture, cases: &[Case], label: &str) {
    let corpus = corpus_bytes(cases);
    // Ensure the corpus format itself parses as E-06.
    parse_bundle_corpus(&corpus).unwrap_or_else(|error| panic!("{label}: {error}"));
    let results = run_bundle_corpus(&CorpusCrypto, &fixture.key_file, &corpus)
        .unwrap_or_else(|error| panic!("{label}: {error}"));
    assert_eq!(results.len(), cases.len(), "{label}: result count");
    for (index, result) in results.iter().enumerate() {
        assert!(
            result.passed(),
            "{label} case {index}: expected ({}, {}), got ({}, {})",
            result.expected_result,
            result.expected_reason,
            result.actual_result,
            result.actual_reason
        );
    }
}

fn group_ids(audiences: &[[u8; 16]]) -> Vec<[u8; 16]> {
    audiences.to_vec()
}

// --- E-06 key injection and corpus format tests ----------------------------

#[test]
fn hkdf_sha256_matches_rfc5869_vector_one() {
    let ikm = [0x0b; 22];
    let salt = [
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c,
    ];
    let info = [0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9];
    assert_eq!(
        hex(&hkdf_sha256_slice(&ikm, &salt, &info)),
        "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"
    );
    // Empty salt and 32 zero-byte salt must produce the same HMAC key.
    let zero_salt = [0u8; 32];
    assert_eq!(
        hkdf_sha256_slice(&[0x42; 32], &[], FIXTURE_INFO_ORG),
        hkdf_sha256_32(&[0x42; 32], &zero_salt, FIXTURE_INFO_ORG)
    );
}

#[test]
fn key_injection_file_derives_and_matches_three_public_keys() {
    let fixture = Fixture::new();
    let material: KeyMaterial =
        load_key_material(&CorpusCrypto, &fixture.key_file).expect("valid key file");
    assert_eq!(material.org_public_key(), &fixture.org_public_key);
    assert_eq!(material.server_public_key(), &fixture.server_public_key);
    assert_eq!(material.device_public_key(), &fixture.device_public_key);
    assert_eq!(hex(material.org_seed()), EXPECTED_ORG_SEED);
    assert_eq!(hex(material.server_seed()), EXPECTED_SERVER_SEED);
    assert_eq!(hex(material.device_seed()), EXPECTED_DEVICE_SEED);
    assert_ne!(material.org_seed(), material.server_seed());
    assert_ne!(material.org_seed(), material.device_seed());
    assert_ne!(material.server_seed(), material.device_seed());

    // Each injected public key mismatch is a load failure.
    for index in 0..3 {
        let mut elements = vec![
            raw_bytes(fixture.org_public_key.as_bytes()),
            raw_bytes(fixture.server_public_key.as_bytes()),
            raw_bytes(fixture.device_public_key.as_bytes()),
            raw_bytes(&TEST_SEED),
        ];
        let mut key = *fixture.org_public_key.as_bytes();
        key[0] ^= 0x01;
        elements[index] = raw_bytes(&key);
        let bad = raw_array(&elements);
        assert_eq!(
            load_key_material(&CorpusCrypto, &bad),
            Err(FixtureError::PublicKeyMismatch(
                ["org", "server", "device"][index]
            ))
        );
    }

    // Wrong arity, extra element, wrong element length and wrong type fail.
    let mut extra = vec![
        raw_bytes(fixture.org_public_key.as_bytes()),
        raw_bytes(fixture.server_public_key.as_bytes()),
        raw_bytes(fixture.device_public_key.as_bytes()),
        raw_bytes(&TEST_SEED),
        raw_uint(0),
    ];
    assert_eq!(
        load_key_material(&CorpusCrypto, &raw_array(&extra)),
        Err(FixtureError::InvalidKeyFile)
    );
    extra.pop();
    let mut bad_len = extra;
    bad_len[3] = raw_bytes(&[0u8; 31]);
    assert_eq!(
        load_key_material(&CorpusCrypto, &raw_array(&bad_len)),
        Err(FixtureError::InvalidKeyFile)
    );
    let mut bad_type = bad_len;
    bad_type[3] = raw_text("not-a-seed");
    let _ = bad_type;
    let mut bad_type_elements = vec![
        raw_bytes(fixture.org_public_key.as_bytes()),
        raw_bytes(fixture.server_public_key.as_bytes()),
        raw_bytes(fixture.device_public_key.as_bytes()),
        raw_text("not-a-seed"),
    ];
    assert_eq!(
        load_key_material(&CorpusCrypto, &raw_array(&bad_type_elements)),
        Err(FixtureError::InvalidKeyFile)
    );
    bad_type_elements.pop();
    let mut short_arity = bad_type_elements;
    short_arity.pop();
    assert_eq!(
        load_key_material(&CorpusCrypto, &raw_array(&short_arity)),
        Err(FixtureError::InvalidKeyFile)
    );
}

#[test]
fn corpus_loader_rejects_malformed_entries_and_unknown_keys() {
    let fixture = Fixture::new();
    let base = || {
        let mut state = CaseState::new(1_700_000_000, fixture.org_id(), fixture.device_id);
        state.module = Some("terminal");
        state
    };

    // Valid minimal entry parses.
    let valid = raw_array(&[raw_array(&[base().encode(), raw_uint(0), raw_uint(255)])]);
    assert_eq!(parse_bundle_corpus(&valid).unwrap().len(), 1);

    // Entry arity.
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[base().encode(), raw_uint(0)])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));
    // Expected result must be 0/1.
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            base().encode(),
            raw_uint(2),
            raw_uint(255)
        ])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));
    // Trailing bytes.
    let mut trailing = valid.clone();
    trailing.push(0);
    assert_eq!(
        parse_bundle_corpus(&trailing),
        Err(FixtureError::InvalidCorpusEncoding)
    );

    // Unknown state key.
    let mut fields = vec![("now", raw_uint(1_700_000_000))];
    let mut state_entries = Vec::new();
    let mut state = base().encode();
    let _ = &mut fields;
    // Build state map with one extra unknown key by decoding? Simpler: append
    // a known base field set manually via CaseState then replace key. Use a
    // direct map with required plus unknown.
    let _ = &mut state;
    let map = text_map(vec![
        ("now", raw_uint(1_700_000_000)),
        ("org_id", bytes16(fixture.org_id().as_bytes())),
        ("device_id", bytes16(fixture.device_id.as_bytes())),
        ("audience", bytes16(&fixture.device_audience())),
        ("groups", bytes16_list(&[])),
        ("last_version", raw_uint(0)),
        ("payload", raw_array(&[])),
        ("unknown_key", raw_uint(0)),
    ]);
    state_entries.push(raw_array(&[map, raw_uint(0), raw_uint(255)]));
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&state_entries)),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));

    // Missing required key (drop payload).
    let map = text_map(vec![
        ("now", raw_uint(1_700_000_000)),
        ("org_id", bytes16(fixture.org_id().as_bytes())),
        ("device_id", bytes16(fixture.device_id.as_bytes())),
        ("audience", bytes16(&fixture.device_audience())),
        ("groups", bytes16_list(&[])),
        ("last_version", raw_uint(0)),
    ]);
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[map, raw_uint(0), raw_uint(255)])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));

    // Wrong type for now.
    let map = text_map(vec![
        ("now", raw_text("now")),
        ("org_id", bytes16(fixture.org_id().as_bytes())),
        ("device_id", bytes16(fixture.device_id.as_bytes())),
        ("audience", bytes16(&fixture.device_audience())),
        ("groups", bytes16_list(&[])),
        ("last_version", raw_uint(0)),
        ("payload", raw_array(&[])),
    ]);
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[map, raw_uint(0), raw_uint(255)])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));

    // phase without module.
    let mut state = base();
    state.module = None;
    state.phase = Some("next_session");
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            state.encode(),
            raw_uint(0),
            raw_uint(255)
        ])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));

    // Module absent requires exactly one payload element.
    let mut state = base();
    state.module = None;
    state.payload = Vec::new();
    assert!(matches!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            state.encode(),
            raw_uint(0),
            raw_uint(255)
        ])])),
        Err(FixtureError::InvalidCorpusEntry { .. })
    ));

    // Unknown requirement: local_action out of range, entitlement unknown,
    // phase unknown, revocation missing synced_at/unknown key, duplicate
    // stored audience.
    for state in {
        let mut s = base();
        s.local_action = Some(2);
        [s]
    } {
        assert!(
            parse_bundle_corpus(&raw_array(&[raw_array(&[
                state.encode(),
                raw_uint(0),
                raw_uint(255)
            ])]))
            .is_err()
        );
    }
    let mut bad_entitlement = base();
    bad_entitlement.module = Some("ui.branding");
    bad_entitlement.entitlement = Some("bogus");
    assert!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            bad_entitlement.encode(),
            raw_uint(0),
            raw_uint(255)
        ])]))
        .is_err()
    );
    let mut bad_phase = base();
    bad_phase.phase = Some("later");
    assert!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            bad_phase.encode(),
            raw_uint(0),
            raw_uint(255)
        ])]))
        .is_err()
    );
    let mut missing_sync = base();
    missing_sync.revocation = Some(RevocationSpec {
        synced_at: 0,
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    });
    let mut encoded = missing_sync.encode();
    // Replace the revocation map's synced_at key with an unknown key by
    // constructing a state map manually is overkill; test a revocation map
    // without synced_at using text_map directly.
    encoded.clear();
    let map = text_map(vec![
        ("now", raw_uint(1_700_000_000)),
        ("org_id", bytes16(fixture.org_id().as_bytes())),
        ("device_id", bytes16(fixture.device_id.as_bytes())),
        ("audience", bytes16(&fixture.device_audience())),
        ("groups", bytes16_list(&[])),
        ("last_version", raw_uint(0)),
        ("payload", raw_array(&[])),
        ("revocation", text_map(vec![])),
    ]);
    assert!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[map, raw_uint(0), raw_uint(255)])])).is_err()
    );

    // Duplicate stored audiences.
    let mut duplicate_stored = base();
    duplicate_stored.module = None;
    let existing = fixture.bytes(fixture.bundle(
        fixture.device_audience(),
        1,
        1_700_000_000 - 10,
        1_700_001_000,
        ApplyPhase::Immediate,
    ));
    duplicate_stored.payload = vec![existing.clone()];
    duplicate_stored.stored = vec![
        fixture.sign(fixture.bundle(
            fixture.device_audience(),
            1,
            1_700_000_000 - 10,
            1_700_001_000,
            ApplyPhase::Immediate,
        )),
        fixture.sign(fixture.bundle(
            fixture.device_audience(),
            2,
            1_700_000_000 - 10,
            1_700_001_000,
            ApplyPhase::Immediate,
        )),
    ];
    assert!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            duplicate_stored.encode(),
            raw_uint(0),
            raw_uint(255)
        ])]))
        .is_err()
    );

    // Non-canonical state map key order: swap entries after canonical
    // encoding by constructing a two-entry map manually is covered by the
    // decoder; duplicate key check.
    let duplicate_map = {
        let mut out = raw_header(5, 9);
        let entries = [
            ("now", raw_uint(1_700_000_000)),
            ("now", raw_uint(1_700_000_001)),
            ("org_id", bytes16(fixture.org_id().as_bytes())),
            ("device_id", bytes16(fixture.device_id.as_bytes())),
            ("audience", bytes16(&fixture.device_audience())),
            ("groups", bytes16_list(&[])),
            ("last_version", raw_uint(0)),
            ("payload", raw_array(&[])),
            ("module", raw_text("terminal")),
        ];
        for (key, value) in entries {
            out.extend_from_slice(&raw_text(key));
            out.extend_from_slice(&value);
        }
        out
    };
    assert!(
        parse_bundle_corpus(&raw_array(&[raw_array(&[
            duplicate_map,
            raw_uint(0),
            raw_uint(255)
        ])]))
        .is_err()
    );
}

// --- E-05 bundle semantics table converted to E-06 cases -------------------

#[test]
fn e05_bundle_semantics_table_cases() {
    let fixture = Fixture::new();
    let now = 1_700_000_000;
    let i = |_v: u64| now - 10;
    let e = |_d: u64| now + 1_000;
    let groups = [[0xa1; 16], [0xb2; 16], [0xc3; 16]];
    let group_a = groups[0];
    let group_b = groups[1];
    let group_c = groups[2];

    let mut cases = Vec::new();

    // 1. 허용과 거부 합성: A allow + B deny -> deny policy_denied.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("session.diagnostics", BundleAction::Allow);
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("session.diagnostics", BundleAction::Deny);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("session.diagnostics");
    state.payload = vec![fixture.bytes(a), fixture.bytes(b)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 2. read_only + time_limited 합성 (30s/60s) -> allow.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::ReadOnly);
    a.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::TimeLimited);
    b.set_time_limited_secs("terminal", 60);
    let mut c = fixture.bundle(group_c, 1, i(0), e(0), ApplyPhase::Immediate);
    c.set_module_action("terminal", BundleAction::TimeLimited);
    c.set_time_limited_secs("terminal", 30);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(a), fixture.bytes(b), fixture.bytes(c)];
    cases.push(Case::new(state, 0, NO_REASON));

    // 3. 검증 실패 번들 제외: A allow + B invalid signature -> allow.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::Allow);
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::Deny);
    let mut bad_b = fixture.bytes(b);
    let last = bad_b.len() - 1;
    bad_b[last] ^= 0x01;
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(a), bad_b];
    cases.push(Case::new(state, 0, NO_REASON));

    // 4. 제한 시간 최소값: A 30s + B 60s -> allow.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::TimeLimited);
    a.set_time_limited_secs("terminal", 30);
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::TimeLimited);
    b.set_time_limited_secs("terminal", 60);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(a), fixture.bytes(b)];
    cases.push(Case::new(state, 0, NO_REASON));

    // 5. 태그 deny 우선: module allow + shell tag deny(terminal) -> deny.
    let mut bundle = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    bundle.set_module_action("terminal", BundleAction::Allow);
    bundle.set_policy_tag("shell", BundleAction::Deny);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(bundle)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 6. 고정 설정 동일 중복 -> allow, value applied once.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::Allow);
    a.set_fixed_setting("remote_terminal", "true", "locked");
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::Allow);
    b.set_fixed_setting("remote_terminal", "true", "locked");
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(a), fixture.bytes(b)];
    cases.push(Case::new(state, 0, NO_REASON));

    // 7. 고정 설정 충돌 (value or lock reason differ) -> deny.
    for (value, reason) in [("false", "locked"), ("true", "other")] {
        let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
        a.set_module_action("terminal", BundleAction::Allow);
        a.set_fixed_setting("remote_terminal", "true", "locked");
        let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
        b.set_module_action("terminal", BundleAction::Allow);
        b.set_fixed_setting("remote_terminal", value, reason);
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.groups = group_ids(&groups);
        state.audience = group_a;
        state.module = Some("terminal");
        state.payload = vec![fixture.bytes(a), fixture.bytes(b)];
        cases.push(Case::new(state, 1, POLICY_DENIED));
    }

    // E-05 rule 3 + rule 4: fixed-setting conflict received during a running
    // session forces deny immediately, including across received bundles and
    // against an existing stored bundle.
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::Allow);
    a.set_fixed_setting("remote_terminal", "true", "locked");
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::Allow);
    b.set_fixed_setting("remote_terminal", "false", "locked");
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.phase = Some("during_session");
    state.payload = vec![fixture.bytes(a.clone()), fixture.bytes(b.clone())];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    let stored = fixture.sign(a);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.last_version = 1;
    state.stored = vec![stored];
    state.module = Some("terminal");
    state.phase = Some("during_session");
    state.payload = vec![fixture.bytes(b)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 8-11. Peer allowlist intersection and omission.
    let p1 = [0x11; 16];
    let p2 = [0x22; 16];
    let mut a = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    a.set_module_action("terminal", BundleAction::Allow);
    a.set_peer_allowlist("terminal", vec![p1]);
    let mut b = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    b.set_module_action("terminal", BundleAction::Allow);
    b.set_peer_allowlist("terminal", vec![p1, p2]);
    let allowlist_payload = vec![fixture.bytes(a.clone()), fixture.bytes(b.clone())];
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = allowlist_payload.clone();
    state.peer_id = Some(p1);
    cases.push(Case::new(state, 0, NO_REASON));
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = allowlist_payload.clone();
    state.peer_id = Some(p2);
    cases.push(Case::new(state, 1, POLICY_DENIED));

    let mut omitted = fixture.bundle(group_a, 1, i(0), e(0), ApplyPhase::Immediate);
    omitted.set_module_action("terminal", BundleAction::Allow);
    let mut limited = fixture.bundle(group_b, 1, i(0), e(0), ApplyPhase::Immediate);
    limited.set_module_action("terminal", BundleAction::Allow);
    limited.set_peer_allowlist("terminal", vec![p1]);
    let omitted_payload = vec![fixture.bytes(omitted), fixture.bytes(limited)];
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = omitted_payload.clone();
    state.peer_id = Some(p1);
    cases.push(Case::new(state, 0, NO_REASON));
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = omitted_payload;
    state.peer_id = Some(p2);
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 12. 미등록 컨트롤러와 비어 있지 않은 목록 -> deny.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = group_ids(&groups);
    state.audience = group_a;
    state.module = Some("terminal");
    state.payload = allowlist_payload;
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 13. 다음 세션 deny의 즉시 강제 (during_session, apply=1) -> deny.
    let mut deny = fixture.bundle(
        fixture.device_audience(),
        1,
        i(0),
        e(0),
        ApplyPhase::NextSession,
    );
    deny.set_module_action("terminal", BundleAction::Deny);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.phase = Some("during_session");
    state.payload = vec![fixture.bytes(deny)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 14. 같은 버전·낮은 버전 재생 -> bundle reject, version not consumed.
    for (last, version) in [(5, 5), (5, 4)] {
        let bundle = fixture.bundle(
            fixture.device_audience(),
            version,
            i(0),
            e(0),
            ApplyPhase::Immediate,
        );
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.last_version = last;
        state.payload = vec![fixture.bytes(bundle)];
        cases.push(Case::new(state, 1, POLICY_DENIED));
    }

    // 15. 만료 후 신규 적용 -> bundle reject.
    let expired = fixture.bundle(
        fixture.device_audience(),
        1,
        now - 100,
        now - 1,
        ApplyPhase::Immediate,
    );
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.payload = vec![fixture.bytes(expired)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 16. 검증된 번들 없음 + local allow -> allow.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    cases.push(Case::new(state, 0, NO_REASON));

    // 17. 모듈 항목 생략 (empty module action map) -> allow.
    let omitted_module = fixture.bundle(
        fixture.device_audience(),
        1,
        i(0),
        e(0),
        ApplyPhase::Immediate,
    );
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(omitted_module)];
    cases.push(Case::new(state, 0, NO_REASON));

    // 18. 상대 허용 목록 항목 생략 또는 빈 목록 -> allow.
    for peers in [None, Some(Vec::new())] {
        let mut bundle = fixture.bundle(
            fixture.device_audience(),
            1,
            i(0),
            e(0),
            ApplyPhase::Immediate,
        );
        bundle.set_module_action("terminal", BundleAction::Allow);
        if let Some(peers) = peers {
            bundle.set_peer_allowlist("terminal", peers);
        }
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.module = Some("terminal");
        state.payload = vec![fixture.bytes(bundle)];
        cases.push(Case::new(state, 0, NO_REASON));
    }

    assert_cases_pass(&fixture, &cases, "E-05 bundle semantics table");
}

// --- E-05 rejection/stale conflict table converted to E-06 cases -----------

#[test]
fn e05_revocation_stale_conflict_table_cases() {
    let fixture = Fixture::new();
    let now = 1_700_000_000;
    let issuer_bytes = *fixture.issuer().as_bytes();
    let device_id = fixture.device_id;
    let device_aud = fixture.device_audience();

    let stored_bundle = |version: u64, expires: u64, configure: &dyn Fn(&mut PolicyBundle)| {
        let mut bundle = fixture.bundle(
            device_aud,
            version,
            expires.saturating_sub(3_600),
            expires,
            ApplyPhase::Immediate,
        );
        configure(&mut bundle);
        fixture.sign(bundle)
    };
    let fresh_bundle = |version: u64, configure: &dyn Fn(&mut PolicyBundle)| {
        let mut bundle = fixture.bundle(
            device_aud,
            version,
            now - 10,
            now + 1_000,
            ApplyPhase::Immediate,
        );
        configure(&mut bundle);
        fixture.bytes(bundle)
    };

    let mut cases = Vec::new();

    // 1. 신선한 목록의 발급자 폐기와 신규 번들 -> reject.
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.payload = vec![fresh_bundle(1, &|_| {})];
    state.revocation = Some(RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: vec![issuer_bytes],
        revoked_device_keys: Vec::new(),
    });
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 2. 신선한 목록의 발급자 폐기와 저장 stale deny -> allow.
    let stored_deny = stored_bundle(1, now - 86_400, &|b| {
        b.set_module_action("terminal", BundleAction::Deny);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_deny.clone()];
    state.module = Some("terminal");
    state.revocation = Some(RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: vec![issuer_bytes],
        revoked_device_keys: Vec::new(),
    });
    cases.push(Case::new(state, 0, NO_REASON));

    // 3. 신선한 목록의 발급자 폐기와 저장 stale 제약 -> allow.
    let stored_read_only = stored_bundle(1, now - 86_400, &|b| {
        b.set_module_action("terminal", BundleAction::ReadOnly);
        b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_read_only];
    state.module = Some("terminal");
    state.revocation = Some(RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: vec![issuer_bytes],
        revoked_device_keys: Vec::new(),
    });
    cases.push(Case::new(state, 0, NO_REASON));

    // 4. 신선한 목록의 로컬 기기 키 폐기 -> allow.
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_deny.clone()];
    state.module = Some("terminal");
    state.revocation = Some(RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: Vec::new(),
        revoked_device_keys: vec![device_aud],
    });
    cases.push(Case::new(state, 0, NO_REASON));

    // 5. 신선한 목록의 로컬 기기 키 폐기와 로컬 deny -> deny.
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_deny.clone()];
    state.module = Some("terminal");
    state.local_action = Some(1);
    state.revocation = Some(RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: Vec::new(),
        revoked_device_keys: vec![device_aud],
    });
    cases.push(Case::new(state, 1, POLICY_DENIED));

    let fresh_rev = || RevocationSpec {
        synced_at: now - 3_600,
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };

    // 6. 만료 후 72시간 이내 위험 모듈 allow -> allow.
    let stored_24h_allow = stored_bundle(1, now - 86_400, &|b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_24h_allow];
    state.module = Some("terminal");
    state.revocation = Some(fresh_rev());
    cases.push(Case::new(state, 0, NO_REASON));

    // 7. 만료 후 72시간 경과 위험 모듈 allow -> deny.
    let stored_73h_allow = stored_bundle(1, now - 262_800, &|b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_73h_allow.clone()];
    state.module = Some("terminal");
    state.revocation = Some(fresh_rev());
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 8. 만료 후 72시간 경과 위험 모듈 deny -> deny.
    let stored_73h_deny = stored_bundle(1, now - 262_800, &|b| {
        b.set_module_action("terminal", BundleAction::Deny);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_73h_deny];
    state.module = Some("terminal");
    state.revocation = Some(fresh_rev());
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 9. 만료 후 72시간 경과 위험 모듈 제약 -> allow.
    for read_only in [true, false] {
        let stored_constraint = stored_bundle(1, now - 262_800, &|b| {
            if read_only {
                b.set_module_action("terminal", BundleAction::ReadOnly);
                b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
            } else {
                b.set_module_action("terminal", BundleAction::TimeLimited);
                b.set_time_limited_secs("terminal", 300);
            }
        });
        let mut state = CaseState::new(now, fixture.org_id(), device_id);
        state.last_version = 1;
        state.stored = vec![stored_constraint];
        state.module = Some("terminal");
        state.revocation = Some(fresh_rev());
        cases.push(Case::new(state, 0, NO_REASON));
    }

    // 10-11. 만료 후 72시간 경과 비위험 모듈 deny/allow.
    let stored_non_risky_deny = stored_bundle(1, now - 262_800, &|b| {
        b.set_module_action("session.diagnostics", BundleAction::Deny);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_non_risky_deny];
    state.module = Some("session.diagnostics");
    state.revocation = Some(fresh_rev());
    cases.push(Case::new(state, 1, POLICY_DENIED));
    let stored_non_risky_allow = stored_bundle(1, now - 262_800, &|b| {
        b.set_module_action("session.diagnostics", BundleAction::Allow);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_non_risky_allow];
    state.module = Some("session.diagnostics");
    state.revocation = Some(fresh_rev());
    cases.push(Case::new(state, 0, NO_REASON));

    let stale_rev = || RevocationSpec {
        synced_at: now - 262_800,
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };

    // 12-16. stale list + bundle not yet expired.
    for (module, configure, expected) in [
        ("terminal", BundleAction::Allow, (1, POLICY_DENIED)),
        ("terminal", BundleAction::Deny, (1, POLICY_DENIED)),
        ("session.diagnostics", BundleAction::Allow, (0, NO_REASON)),
        (
            "session.diagnostics",
            BundleAction::Deny,
            (1, POLICY_DENIED),
        ),
    ] {
        let payload = fresh_bundle(1, &|b| b.set_module_action(module, configure));
        let mut state = CaseState::new(now, fixture.org_id(), device_id);
        state.module = Some(module);
        state.payload = vec![payload];
        state.revocation = Some(stale_rev());
        cases.push(Case::new(state, expected.0, expected.1));
    }
    // 14. stale list + risky constraint -> allow.
    let payload_constraint = fresh_bundle(1, &|b| {
        b.set_module_action("terminal", BundleAction::ReadOnly);
        b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    });
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.module = Some("terminal");
    state.payload = vec![payload_constraint];
    state.revocation = Some(stale_rev());
    cases.push(Case::new(state, 0, NO_REASON));

    // 17. stale list with already recorded issuer revocation -> reject.
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.payload = vec![fresh_bundle(1, &|_| {})];
    state.revocation = Some(RevocationSpec {
        synced_at: now - 262_800,
        revoked_issuers: vec![issuer_bytes],
        revoked_device_keys: Vec::new(),
    });
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // 18. stale list + expired 73h risky allow -> deny.
    let mut state = CaseState::new(now, fixture.org_id(), device_id);
    state.last_version = 1;
    state.stored = vec![stored_73h_allow];
    state.module = Some("terminal");
    state.revocation = Some(stale_rev());
    cases.push(Case::new(state, 1, POLICY_DENIED));

    assert_cases_pass(&fixture, &cases, "E-05 revocation/stale conflict table");
}

// --- E-06 loader key semantics and remaining E-08 cells --------------------

#[test]
fn e06_loader_handles_last_versions_stored_and_optional_inputs() {
    let fixture = Fixture::new();
    let now = 1_700_000_000;
    let device_aud = fixture.device_audience();
    let other_aud = [0x99; 16];
    let mut cases = Vec::new();

    // last_versions map wins over last_version for audience.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.last_version = 1;
    state.last_versions = Some(BTreeMap::from([(device_aud, 5)]));
    let bundle = fixture.bundle(device_aud, 5, now - 10, now + 1_000, ApplyPhase::Immediate);
    state.payload = vec![fixture.bytes(bundle)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // last_versions present but lacking audience key falls back to last_version.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.last_version = 5;
    state.last_versions = Some(BTreeMap::from([(other_aud, 9)]));
    let bundle = fixture.bundle(device_aud, 5, now - 10, now + 1_000, ApplyPhase::Immediate);
    state.payload = vec![fixture.bytes(bundle)];
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // last_versions and last_version both zero: version 1 accepted.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.last_version = 0;
    state.last_versions = Some(BTreeMap::from([(other_aud, 9)]));
    let bundle = fixture.bundle(device_aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    state.payload = vec![fixture.bytes(bundle)];
    cases.push(Case::new(state, 0, NO_REASON));

    // Pre-verified stored bundle is not re-verified: expired read_only with
    // zero signature still supplies policy input.
    let mut stored = fixture.bundle(
        device_aud,
        1,
        now - 90_000,
        now - 86_400,
        ApplyPhase::Immediate,
    );
    stored.set_module_action("terminal", BundleAction::ReadOnly);
    stored.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.last_version = 1;
    state.stored = vec![stored];
    state.module = Some("terminal");
    cases.push(Case::new(state, 0, NO_REASON));

    // audit_available and entitlement inputs flow to E-08 priority.
    let mut allow = fixture.bundle(device_aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    allow.set_module_action("terminal", BundleAction::Allow);
    let allow_bytes = fixture.bytes(allow);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.payload = vec![allow_bytes.clone()];
    state.audit_available = Some(false);
    cases.push(Case::new(state, 1, 13));

    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("ui.branding");
    state.payload = vec![fixture.bytes(fixture.bundle(
        device_aud,
        1,
        now - 10,
        now + 1_000,
        ApplyPhase::Immediate,
    ))];
    state.entitlement = Some("none");
    cases.push(Case::new(state, 1, 6));

    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("ui.branding");
    state.payload = vec![fixture.bytes(fixture.bundle(
        device_aud,
        1,
        now - 10,
        now + 1_000,
        ApplyPhase::Immediate,
    ))];
    state.entitlement = Some("expired");
    cases.push(Case::new(state, 1, 7));

    // local_action=1 denies a non-risky module.
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("session.diagnostics");
    state.local_action = Some(1);
    cases.push(Case::new(state, 1, POLICY_DENIED));

    // E-08 multi-failure priority cells through the corpus runner.
    let mut approval = fixture.bundle(device_aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    approval.set_module_action("terminal", BundleAction::ApprovalRequired);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(approval.clone())];
    state.audit_available = Some(false);
    cases.push(Case::new(state, 1, 13));
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(approval)];
    state.audit_available = Some(false);
    state.local_action = Some(1);
    cases.push(Case::new(state, 1, 13));

    let mut read_only = fixture.bundle(device_aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    read_only.set_module_action("terminal", BundleAction::ReadOnly);
    read_only.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(read_only)];
    state.audit_available = Some(false);
    cases.push(Case::new(state, 1, 13));

    for (module, action, expected) in [
        ("terminal", BundleAction::Deny, (1, 13)),
        ("terminal", BundleAction::Allow, (1, 13)),
        ("session.diagnostics", BundleAction::Deny, (1, 4)),
        ("session.diagnostics", BundleAction::Allow, (0, NO_REASON)),
    ] {
        let mut bundle =
            fixture.bundle(device_aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
        bundle.set_module_action(module, action);
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.module = Some(module);
        state.payload = vec![fixture.bytes(bundle)];
        state.audit_available = Some(false);
        cases.push(Case::new(state, expected.0, expected.1));
    }

    // Risky module, audit unavailable, TTL-expired allow -> audit_unavailable.
    let expired_allow = fixture.bundle(
        device_aud,
        1,
        now - 300_000,
        now - 262_800,
        ApplyPhase::Immediate,
    );
    let mut expired_allow = expired_allow;
    expired_allow.set_module_action("terminal", BundleAction::Allow);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.last_version = 1;
    state.stored = vec![fixture.sign(expired_allow)];
    state.module = Some("terminal");
    state.audit_available = Some(false);
    cases.push(Case::new(state, 1, 13));

    // Peer ID present and group-matched audience.
    let group = [0x71; 16];
    let peer = [0x72; 16];
    let mut bundle = fixture.bundle(group, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    bundle.set_module_action("terminal", BundleAction::Allow);
    bundle.set_peer_allowlist("terminal", vec![peer]);
    let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
    state.groups = vec![group];
    state.audience = group;
    state.module = Some("terminal");
    state.payload = vec![fixture.bytes(bundle)];
    state.peer_id = Some(peer);
    cases.push(Case::new(state, 0, NO_REASON));

    assert_cases_pass(&fixture, &cases, "E-06 loader semantics");
}

#[test]
fn e05_integrity_rejection_rows_are_rejected_through_corpus() {
    let fixture = Fixture::new();
    let now = 1_700_000_000;
    let aud = fixture.device_audience();
    let valid = fixture.bytes(fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate));

    let mut payloads: Vec<Vec<u8>> = Vec::new();
    // Invalid signature.
    let mut tampered = valid.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 1;
    payloads.push(tampered);
    // Trailing bytes.
    let mut trailing = valid.clone();
    trailing.push(0);
    payloads.push(trailing);
    // Truncated.
    payloads.push(valid[..valid.len() - 1].to_vec());
    // Wrong arity (array 15 header plus valid body after first).
    let mut fifteen = vec![0x8f];
    fifteen.extend_from_slice(&valid[1..]);
    payloads.push(fifteen);
    // Non-canonical integer: version 1 encoded as 0x18 0x01. Locate version
    // element by rebuilding a raw bundle with non-canonical version.
    payloads.push(raw_bundle_with_version(&fixture, &[0x18, 0x01]));

    let mut cases = Vec::new();
    for payload in payloads {
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.payload = vec![payload];
        cases.push(Case::new(state, 1, POLICY_DENIED));
    }

    // Unknown module, read_only mismatch, zero time limit, unknown tag and
    // invalid fixed setting value are all bundle rejections.
    let mut unknown_module = fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    unknown_module.set_module_action("nope.module", BundleAction::Allow);
    let mut read_only_mismatch =
        fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    read_only_mismatch.set_module_action("terminal", BundleAction::ReadOnly);
    read_only_mismatch.set_read_only_kind("terminal", ReadOnlyKind::ViewOnly);
    let mut zero_time = fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    zero_time.set_module_action("terminal", BundleAction::TimeLimited);
    zero_time.set_time_limited_secs("terminal", 0);
    let mut unknown_tag = fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    unknown_tag.set_policy_tag("bogus", BundleAction::Deny);
    let mut bad_setting = fixture.bundle(aud, 1, now - 10, now + 1_000, ApplyPhase::Immediate);
    bad_setting.set_fixed_setting("remote_terminal", "maybe", "locked");

    for bad in [
        unknown_module,
        read_only_mismatch,
        zero_time,
        unknown_tag,
        bad_setting,
    ] {
        let mut state = CaseState::new(now, fixture.org_id(), fixture.device_id);
        state.payload = vec![fixture.bytes(bad)];
        cases.push(Case::new(state, 1, POLICY_DENIED));
    }

    assert_cases_pass(&fixture, &cases, "E-05 integrity rejection rows");
}

fn raw_bundle_with_version(fixture: &Fixture, version: &[u8]) -> Vec<u8> {
    let aud = fixture.device_audience();
    let elements = vec![
        raw_bytes(fixture.org_id().as_bytes()),
        raw_bytes(&aud),
        version.to_vec(),
        raw_uint(1_700_000_000 - 10),
        raw_uint(1_700_001_000),
        raw_header(5, 0),
        raw_header(5, 0),
        raw_header(5, 0),
        raw_header(5, 0),
        raw_header(5, 0),
        raw_bytes(fixture.issuer().as_bytes()),
        raw_header(5, 0),
        raw_uint(0),
        raw_bytes(&[0u8; 64]),
    ];
    raw_array(&elements)
}

#[test]
fn legacy_fixture_info_strings_are_accepted_for_one_major() {
    let org_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], LEGACY_FIXTURE_INFO_ORG);
    let server_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], LEGACY_FIXTURE_INFO_SERVER);
    let device_seed = hkdf_sha256_32(&TEST_SEED, &[0; 32], LEGACY_FIXTURE_INFO_DEVICE);
    assert_eq!(
        hex(&org_seed),
        "cce8e7f7412c29200b84344466f3a69a86dd31b36b5946f11967620c5acbc158"
    );
    assert_eq!(
        hex(&server_seed),
        "4639bcdae5d149bc1be5274cfb7bc448c3420951e6119d4ae7bf4eab5d42ab01"
    );
    assert_eq!(
        hex(&device_seed),
        "f58013b64ab393289abd4bc4d4d27ed3d5dbcd8b62ba62686a74013ee8f437df"
    );
    let org_public_key = fixture_public_key(&org_seed);
    let server_public_key = fixture_public_key(&server_seed);
    let device_public_key = fixture_public_key(&device_seed);
    let key_file = raw_array(&[
        raw_bytes(org_public_key.as_bytes()),
        raw_bytes(server_public_key.as_bytes()),
        raw_bytes(device_public_key.as_bytes()),
        raw_bytes(&TEST_SEED),
    ]);
    let material = load_key_material(&CorpusCrypto, &key_file).unwrap();
    assert_eq!(material.org_seed(), &org_seed);
    assert_eq!(material.server_seed(), &server_seed);
    assert_eq!(material.device_seed(), &device_seed);
}
