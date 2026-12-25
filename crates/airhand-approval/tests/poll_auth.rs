//! Polling authentication, nonce replay window and clock-tolerance tests.

mod common;

use airhand_approval::{
    APPROVAL_POLL_SIGNATURE_DOMAIN, ApprovalError, Ed25519Crypto, PollAuthExpectation,
    PollAuthPayload, PollReplayGuard, RequestId,
};
use airhand_module::identity::{IdentityCrypto, OrgId};
use common::{FixtureKeys, host_key_hash, resign_with_domain, sample_context};

fn expectation(keys: &FixtureKeys, request_id: RequestId) -> PollAuthExpectation {
    PollAuthExpectation {
        org_id: keys.org_id,
        request_id,
        host_key_hash: host_key_hash(keys),
    }
}

#[test]
fn nonce_namespaces_are_independent_by_org_request_and_host_key() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let nonce = [0x44; 16];
    let mut guard = PollReplayGuard::new();

    let payload_a = PollAuthPayload::sign(context.request_id, nonce, 1_000, &keys.host).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation(&keys, context.request_id),
            &payload_a.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();

    // Same key tuple and nonce inside the window is rejected.
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation(&keys, context.request_id),
            &payload_a.to_cbor().unwrap(),
            1_005,
        ),
        Err(ApprovalError::PollNonceReused)
    );

    // Different request ID is an independent namespace.
    let request_b = RequestId::from_bytes([0x55; 16]);
    let payload_b = PollAuthPayload::sign(request_b, nonce, 1_000, &keys.host).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation(&keys, request_b),
            &payload_b.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();

    // Different organization ID is an independent namespace.
    let mut other_org = expectation(&keys, context.request_id);
    other_org.org_id = OrgId::from_bytes([0xBB; 16]);
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &other_org,
            &payload_a.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();

    // Different host registration key is an independent namespace.
    let other_host_expectation = PollAuthExpectation {
        org_id: keys.org_id,
        request_id: context.request_id,
        host_key_hash: Ed25519Crypto.sha256(keys.other.public_key().as_bytes()),
    };
    let other_host_payload =
        PollAuthPayload::sign(context.request_id, nonce, 1_000, &keys.other).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.other.public_key(),
            &other_host_expectation,
            &other_host_payload.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();
}

#[test]
fn nonce_window_is_sixty_seconds_from_first_acceptance() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let nonce = [0x44; 16];
    let mut guard = PollReplayGuard::new();
    let exp = expectation(&keys, context.request_id);

    let first = PollAuthPayload::sign(context.request_id, nonce, 1_000, &keys.host).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &first.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();

    let at_59 = PollAuthPayload::sign(context.request_id, nonce, 1_059, &keys.host).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &at_59.to_cbor().unwrap(),
            1_059,
        ),
        Err(ApprovalError::PollNonceReused)
    );

    // At exactly 60 seconds the nonce has left the store.
    let at_60 = PollAuthPayload::sign(context.request_id, nonce, 1_060, &keys.host).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &at_60.to_cbor().unwrap(),
            1_060,
        )
        .unwrap();

    // The window restarted at 1,060.
    let at_119 = PollAuthPayload::sign(context.request_id, nonce, 1_119, &keys.host).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &at_119.to_cbor().unwrap(),
            1_119,
        ),
        Err(ApprovalError::PollNonceReused)
    );
}

#[test]
fn timestamp_tolerance_is_thirty_seconds() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let mut guard = PollReplayGuard::new();
    let exp = expectation(&keys, context.request_id);

    for (nonce_byte, timestamp, now) in [(1u8, 970u64, 1_000u64), (2u8, 1_030u64, 1_000u64)] {
        let payload =
            PollAuthPayload::sign(context.request_id, [nonce_byte; 16], timestamp, &keys.host)
                .unwrap();
        guard
            .authenticate(
                &Ed25519Crypto,
                &keys.host.public_key(),
                &exp,
                &payload.to_cbor().unwrap(),
                now,
            )
            .unwrap();
    }

    let too_old = PollAuthPayload::sign(context.request_id, [3u8; 16], 969, &keys.host).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &too_old.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::PollTimestampTooOld { skew: 31 })
    );

    let future = PollAuthPayload::sign(context.request_id, [4u8; 16], 1_031, &keys.host).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &future.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::PollTimestampInFuture { skew: 31 })
    );
}

#[test]
fn signature_request_and_host_key_mismatches_are_rejected() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let exp = expectation(&keys, context.request_id);
    let payload = PollAuthPayload::sign(context.request_id, [0x44; 16], 1_000, &keys.host).unwrap();
    let mut guard = PollReplayGuard::new();

    // Request ID mismatch is rejected before signature acceptance.
    let wrong_request = expectation(&keys, RequestId::from_bytes([0x66; 16]));
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &wrong_request,
            &payload.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::PollRequestMismatch)
    );

    // Host key hash mismatch in the server expectation.
    let mut wrong_host_hash = exp;
    wrong_host_hash.host_key_hash[0] ^= 0x01;
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &wrong_host_hash,
            &payload.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::PollHostKeyMismatch)
    );

    // Signature made by another device key fails verification.
    let wrong_signer =
        PollAuthPayload::sign(context.request_id, [0x45; 16], 1_000, &keys.other).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &wrong_signer.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::InvalidSignature {
            what: "poll authentication"
        })
    );

    // Tampered signature byte.
    let mut bytes = payload.to_cbor().unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01;
    assert_eq!(
        guard.authenticate(&Ed25519Crypto, &keys.host.public_key(), &exp, &bytes, 1_000,),
        Err(ApprovalError::InvalidSignature {
            what: "poll authentication"
        })
    );

    // Signature made over the approval registration domain fails.
    let wrong_domain_sig = resign_with_domain(
        &payload.signing_input().unwrap(),
        airhand_approval::APPROVAL_REGISTER_SIGNATURE_DOMAIN,
        &keys.host,
    );
    let mut items = airhand_audit::cbor::decode_canonical(&payload.to_cbor().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .to_vec();
    items[3] = airhand_audit::cbor::Value::Bytes(wrong_domain_sig.as_bytes().to_vec());
    let wrong_domain_bytes =
        airhand_audit::cbor::encode_canonical(&airhand_audit::cbor::Value::Array(items)).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &wrong_domain_bytes,
            1_000,
        ),
        Err(ApprovalError::InvalidSignature {
            what: "poll authentication"
        })
    );

    // Non-canonical payload bytes.
    let mut non_canonical = payload.to_cbor().unwrap();
    non_canonical[0] = 0x98;
    non_canonical.insert(1, 0x04);
    assert!(matches!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &non_canonical,
            1_000,
        ),
        Err(ApprovalError::Cbor(_))
    ));

    // Wrong arity and zero request ID.
    assert!(matches!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &[0x83, 0x00, 0x00, 0x00],
            1_000,
        ),
        Err(ApprovalError::Shape(_))
    ));
    assert_eq!(
        PollAuthPayload::sign(RequestId::cancel_all(), [0x47; 16], 1_000, &keys.host),
        Err(ApprovalError::ZeroRequestId)
    );
}

#[test]
fn failed_authentication_does_not_consume_the_nonce() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let exp = expectation(&keys, context.request_id);
    let mut guard = PollReplayGuard::new();
    let nonce = [0x44; 16];

    let stale = PollAuthPayload::sign(context.request_id, nonce, 900, &keys.host).unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &stale.to_cbor().unwrap(),
            1_000,
        ),
        Err(ApprovalError::PollTimestampTooOld { skew: 100 })
    );
    let fresh = PollAuthPayload::sign(context.request_id, nonce, 1_000, &keys.host).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &fresh.to_cbor().unwrap(),
            1_000,
        )
        .unwrap();
    assert_eq!(
        guard.authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &exp,
            &fresh.to_cbor().unwrap(),
            1_001,
        ),
        Err(ApprovalError::PollNonceReused)
    );
}

#[test]
fn poll_domain_constant_is_used_by_the_poll_payload() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let payload = PollAuthPayload::sign(context.request_id, [0x44; 16], 1_000, &keys.host).unwrap();
    let input = payload.signing_input().unwrap();
    assert!(input.starts_with(APPROVAL_POLL_SIGNATURE_DOMAIN.as_bytes()));
    assert_eq!(input[APPROVAL_POLL_SIGNATURE_DOMAIN.len()], 0x00);
}
