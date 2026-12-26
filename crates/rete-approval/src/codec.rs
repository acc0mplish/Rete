//! Shared canonical CBOR and domain-separated signing-input helpers.
//!
//! PRD-1 section 6 freezes the signing input as:
//! `domain || 0x00 || u32 BE length || canonical CBOR array bytes`, where the
//! array header is rewritten to the number of signed elements (the signature
//! element is excluded). All approval messages use unsigned integers, byte
//! strings, arrays and `null`, so the strict canonical codec from the audit
//! layer is reused directly; non-canonical input is rejected.

use rete_audit::cbor::{Value, encode_canonical};
use rete_module::identity::{IdentityCrypto, PublicKey, Signature};

use crate::RequestId;
use crate::error::ApprovalError;

/// Encodes a canonical CBOR value.
pub(crate) fn encode_value(value: &Value) -> Result<Vec<u8>, ApprovalError> {
    encode_canonical(value).map_err(ApprovalError::Cbor)
}

/// Encodes a canonical CBOR array.
pub(crate) fn encode_array(items: Vec<Value>) -> Result<Vec<u8>, ApprovalError> {
    encode_value(&Value::Array(items))
}

/// Borrows a decoded CBOR array and enforces the exact element count.
pub(crate) fn decode_array_shape<'a>(
    value: &'a Value,
    expected_len: usize,
    what: &'static str,
) -> Result<&'a [Value], ApprovalError> {
    match value {
        Value::Array(items) if items.len() == expected_len => Ok(items),
        _ => Err(ApprovalError::Shape(what)),
    }
}

/// Builds `domain || 0x00 || u32 BE length || body` (PRD-1 section 6).
pub(crate) fn signature_input(domain: &str, body: &[u8]) -> Result<Vec<u8>, ApprovalError> {
    let length = u32::try_from(body.len())
        .map_err(|_| ApprovalError::Shape("signing input exceeds u32 length"))?;
    let mut out = Vec::with_capacity(domain.len() + 1 + 4 + body.len());
    out.extend_from_slice(domain.as_bytes());
    out.push(0x00);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(body);
    Ok(out)
}

/// Encodes `body_items` as a canonical array and prefixes the signing domain.
pub(crate) fn signing_input_for_items(
    domain: &str,
    body_items: Vec<Value>,
) -> Result<Vec<u8>, ApprovalError> {
    let body = encode_array(body_items)?;
    signature_input(domain, &body)
}

/// Verifies an Ed25519 signature against a primary signing input or its
/// legacy-domain counterpart (one-major compatibility window).
pub(crate) fn verify_ed25519_with_domains(
    crypto: &impl IdentityCrypto,
    public_key: &PublicKey,
    primary_input: &[u8],
    legacy_input: &[u8],
    signature: &Signature,
) -> bool {
    crypto.verify_ed25519(public_key, primary_input, signature)
        || crypto.verify_ed25519(public_key, legacy_input, signature)
}

/// Extracts a fixed-length byte string field.
pub(crate) fn exact_bytes<const N: usize>(
    value: &Value,
    field: &'static str,
) -> Result<[u8; N], ApprovalError> {
    let bytes = value.as_bytes().ok_or(ApprovalError::Field {
        field,
        reason: "expected a byte string",
    })?;
    if bytes.len() != N {
        return Err(ApprovalError::Field {
            field,
            reason: "wrong byte length",
        });
    }
    let mut out = [0u8; N];
    out.copy_from_slice(bytes);
    Ok(out)
}

/// Extracts a variable-length byte string field.
pub(crate) fn bytes_vec(value: &Value, field: &'static str) -> Result<Vec<u8>, ApprovalError> {
    value
        .as_bytes()
        .map(ToOwned::to_owned)
        .ok_or(ApprovalError::Field {
            field,
            reason: "expected a byte string",
        })
}

/// Extracts an unsigned integer field.
pub(crate) fn unsigned(value: &Value, field: &'static str) -> Result<u64, ApprovalError> {
    value.as_u64().ok_or(ApprovalError::Field {
        field,
        reason: "expected an unsigned integer",
    })
}

/// Extracts a `u16` field.
pub(crate) fn u16_value(value: &Value, field: &'static str) -> Result<u16, ApprovalError> {
    let raw = unsigned(value, field)?;
    u16::try_from(raw).map_err(|_| ApprovalError::Field {
        field,
        reason: "value does not fit in u16",
    })
}

/// Extracts a non-zero 128-bit request identifier field.
pub(crate) fn request_id_field(
    value: &Value,
    field: &'static str,
) -> Result<RequestId, ApprovalError> {
    let bytes = exact_bytes::<16>(value, field)?;
    let request_id = RequestId::from_bytes(bytes);
    if request_id.is_zero() {
        return Err(ApprovalError::ZeroRequestId);
    }
    Ok(request_id)
}
