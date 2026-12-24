//! E-06 fixture corpus loader and runner for local audit storage.
//!
//! The frozen corpus file is a canonical CBOR array of entries
//! `[input_state_map, expected_result u8, expected_reason u8]`. Input state
//! maps use only the frozen audit corpus keys; unknown keys and duplicate keys
//! are load failures.

use thiserror::Error;

use crate::cbor::{Value, decode_canonical, encode_canonical};
use crate::engine::{
    DEFAULT_CAP_BYTES, DEFAULT_RETENTION_SECS, VerifyResult, append_bytes, delete_bytes,
    recover_bytes, verify_bytes,
};
use crate::error::CborError;
use crate::record::AuditRecord;

/// Supported audit corpus operations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditOp {
    /// Verify payload bytes without mutation.
    Verify,
    /// Truncate an incomplete trailing frame and verify.
    Recover,
    /// Append records framed in canonical CBOR and verify.
    Append,
    /// Apply deletion/anchor rules and verify.
    Delete,
}

impl AuditOp {
    /// Frozen string spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            AuditOp::Verify => "verify",
            AuditOp::Recover => "recover",
            AuditOp::Append => "append",
            AuditOp::Delete => "delete",
        }
    }

    /// Parses one frozen operation name.
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "verify" => Some(AuditOp::Verify),
            "recover" => Some(AuditOp::Recover),
            "append" => Some(AuditOp::Append),
            "delete" => Some(AuditOp::Delete),
            _ => None,
        }
    }
}

/// Audit corpus input state map.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditCaseInput {
    /// Verification, retention, capacity and deletion reference time.
    pub now: u64,
    /// Raw audit file bytes before the operation.
    pub payload: Vec<u8>,
    /// Operation to execute.
    pub op: AuditOp,
    /// Records to append (append op only; empty otherwise).
    pub records: Vec<AuditRecord>,
    /// Capacity cap override.
    pub cap_bytes: u64,
    /// Retention period override in seconds.
    pub retention_secs: u64,
    /// Expected output file bytes, when present.
    pub expect_file: Option<Vec<u8>>,
}

impl AuditCaseInput {
    /// Creates an input with the frozen default cap and retention period.
    pub fn new(now: u64, payload: Vec<u8>, op: AuditOp) -> Self {
        Self {
            now,
            payload,
            op,
            records: Vec::new(),
            cap_bytes: DEFAULT_CAP_BYTES,
            retention_secs: DEFAULT_RETENTION_SECS,
            expect_file: None,
        }
    }
}

/// One loaded E-06 corpus entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditCase {
    /// Zero-based position in the corpus file.
    pub index: usize,
    /// Input state map.
    pub input: AuditCaseInput,
    /// Expected result (`0` accepted, `1` rejected).
    pub expected_result: u8,
    /// Expected reason byte (last complete record reason, or 255).
    pub expected_reason: u8,
}

/// Result of executing one case.
#[derive(Clone, Debug)]
pub struct CaseOutcome {
    /// Output bytes after the operation.
    pub output: Vec<u8>,
    /// Whether verification (and `expect_file`, when present) passed.
    pub accepted: bool,
    /// Last complete record reason byte after the operation.
    pub reason: u8,
    /// Final verification result.
    pub verify: VerifyResult,
    /// Exact file comparison result when `expect_file` was supplied.
    pub file_matches: Option<bool>,
}

/// One corpus entry mismatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CorpusFailure {
    /// Zero-based corpus index.
    pub index: usize,
    /// Human-readable summary.
    pub detail: String,
    /// Expected result byte.
    pub expected_result: u8,
    /// Actual result byte (`0` or `1`).
    pub actual_result: u8,
    /// Expected reason byte.
    pub expected_reason: u8,
    /// Actual reason byte.
    pub actual_reason: u8,
}

/// Aggregate corpus execution report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CorpusReport {
    /// Number of cases executed.
    pub total: usize,
    /// Number of cases matching result, reason and `expect_file`.
    pub passed: usize,
    /// Mismatches in corpus order.
    pub failures: Vec<CorpusFailure>,
}

impl CorpusReport {
    /// Returns true when every case passed.
    pub fn all_passed(&self) -> bool {
        self.failures.is_empty()
    }
}

/// Corpus file loading error.
#[derive(Debug, Error)]
pub enum CorpusError {
    /// Underlying canonical CBOR failure.
    #[error(transparent)]
    Cbor(#[from] CborError),
    /// One entry violated the frozen input map schema.
    #[error("corpus entry {index}: {detail}")]
    Entry {
        /// Zero-based entry index.
        index: usize,
        /// Specific schema/type violation.
        detail: String,
    },
}

fn entry_error(index: usize, detail: impl Into<String>) -> CorpusError {
    CorpusError::Entry {
        index,
        detail: detail.into(),
    }
}

/// Loads and validates an E-06 audit corpus from canonical CBOR bytes.
pub fn load_corpus(bytes: &[u8]) -> Result<Vec<AuditCase>, CorpusError> {
    let root = decode_canonical(bytes)?;
    let entries = root
        .as_array()
        .ok_or_else(|| entry_error(0, "corpus root must be an array"))?;
    let mut cases = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        cases.push(parse_entry(index, entry)?);
    }
    Ok(cases)
}

fn parse_entry(index: usize, entry: &Value) -> Result<AuditCase, CorpusError> {
    let items = entry
        .as_array()
        .ok_or_else(|| entry_error(index, "entry must be a 3-element array"))?;
    if items.len() != 3 {
        return Err(entry_error(
            index,
            format!("entry must have 3 elements, found {}", items.len()),
        ));
    }
    let input = parse_input_map(index, &items[0])?;
    let expected_result = parse_u8(index, &items[1], "expected result")?;
    if expected_result > 1 {
        return Err(entry_error(
            index,
            format!("expected result must be 0 or 1, found {expected_result}"),
        ));
    }
    let expected_reason = parse_u8(index, &items[2], "expected reason")?;
    Ok(AuditCase {
        index,
        input,
        expected_result,
        expected_reason,
    })
}

fn parse_input_map(index: usize, value: &Value) -> Result<AuditCaseInput, CorpusError> {
    let entries = value
        .as_map()
        .ok_or_else(|| entry_error(index, "input state must be a map"))?;
    let mut now = None;
    let mut payload = None;
    let mut op = None;
    let mut records = None;
    let mut cap_bytes = None;
    let mut retention_secs = None;
    let mut expect_file = None;

    for (key_value, field_value) in entries {
        let key = key_value
            .as_text()
            .ok_or_else(|| entry_error(index, "input state map keys must be strings"))?;
        match key {
            "now" => now = Some(parse_u64(index, field_value, "now")?),
            "payload" => {
                payload = Some(parse_bstr(index, field_value, "payload")?.to_vec());
            }
            "op" => {
                let text = field_value
                    .as_text()
                    .ok_or_else(|| entry_error(index, "op must be a string"))?;
                let parsed = AuditOp::parse(text)
                    .ok_or_else(|| entry_error(index, format!("unknown op {text:?}")))?;
                op = Some(parsed);
            }
            "records" => {
                let list = field_value
                    .as_array()
                    .ok_or_else(|| entry_error(index, "records must be an array"))?;
                let mut decoded = Vec::with_capacity(list.len());
                for (record_index, item) in list.iter().enumerate() {
                    let record = AuditRecord::from_value(item).map_err(|error| {
                        entry_error(index, format!("records[{record_index}] invalid: {error}"))
                    })?;
                    decoded.push(record);
                }
                records = Some(decoded);
            }
            "cap_bytes" => cap_bytes = Some(parse_u64(index, field_value, "cap_bytes")?),
            "retention_secs" => {
                retention_secs = Some(parse_u64(index, field_value, "retention_secs")?)
            }
            "expect_file" => {
                expect_file = Some(parse_bstr(index, field_value, "expect_file")?.to_vec());
            }
            "org_id" => check_bstr_len16(index, field_value, "org_id")?,
            "device_id" => check_bstr_len16(index, field_value, "device_id")?,
            "audience" => check_bstr_len16(index, field_value, "audience")?,
            "groups" => {
                let list = field_value
                    .as_array()
                    .ok_or_else(|| entry_error(index, "groups must be an array"))?;
                for item in list {
                    check_bstr_len16(index, item, "groups element")?;
                }
            }
            "last_version" => {
                parse_u64(index, field_value, "last_version")?;
            }
            "last_versions" => {
                let map = field_value
                    .as_map()
                    .ok_or_else(|| entry_error(index, "last_versions must be a map"))?;
                for (map_key, map_value) in map {
                    check_bstr_len16(index, map_key, "last_versions key")?;
                    parse_u64(index, map_value, "last_versions value")?;
                }
            }
            other => {
                return Err(entry_error(
                    index,
                    format!("unknown input state key {other:?}"),
                ));
            }
        }
    }

    let now = now.ok_or_else(|| entry_error(index, "missing required key \"now\""))?;
    let payload = payload.ok_or_else(|| entry_error(index, "missing required key \"payload\""))?;
    let op = op.ok_or_else(|| entry_error(index, "missing required key \"op\""))?;
    if op == AuditOp::Append && records.is_none() {
        return Err(entry_error(index, "append op requires the \"records\" key"));
    }
    if op != AuditOp::Append && records.is_some() {
        return Err(entry_error(
            index,
            "\"records\" is forbidden unless op is \"append\"",
        ));
    }
    Ok(AuditCaseInput {
        now,
        payload,
        op,
        records: records.unwrap_or_default(),
        cap_bytes: cap_bytes.unwrap_or(DEFAULT_CAP_BYTES),
        retention_secs: retention_secs.unwrap_or(DEFAULT_RETENTION_SECS),
        expect_file,
    })
}

fn parse_u64(index: usize, value: &Value, field: &str) -> Result<u64, CorpusError> {
    value
        .as_u64()
        .ok_or_else(|| entry_error(index, format!("{field} must be a u64")))
}

fn parse_u8(index: usize, value: &Value, field: &str) -> Result<u8, CorpusError> {
    let number = value
        .as_u64()
        .ok_or_else(|| entry_error(index, format!("{field} must be a u8")))?;
    u8::try_from(number).map_err(|_| entry_error(index, format!("{field} exceeds u8")))
}

fn parse_bstr<'a>(index: usize, value: &'a Value, field: &str) -> Result<&'a [u8], CorpusError> {
    value
        .as_bytes()
        .ok_or_else(|| entry_error(index, format!("{field} must be a bstr")))
}

fn check_bstr_len16(index: usize, value: &Value, field: &str) -> Result<(), CorpusError> {
    let bytes = parse_bstr(index, value, field)?;
    if bytes.len() != 16 {
        return Err(entry_error(
            index,
            format!("{field} must be a 16-byte bstr, found {}", bytes.len()),
        ));
    }
    Ok(())
}

/// Executes one loaded case.
pub fn run_case(case: &AuditCase) -> CaseOutcome {
    let input = &case.input;
    let (output, verify) = match input.op {
        AuditOp::Verify => {
            let verify = verify_bytes(&input.payload);
            (input.payload.clone(), verify)
        }
        AuditOp::Recover => {
            let recovered = recover_bytes(&input.payload);
            (recovered.output, recovered.verify)
        }
        AuditOp::Append => match append_bytes(&input.payload, &input.records) {
            Ok(appended) => (appended.output, appended.verify),
            Err(_) => {
                let verify = verify_bytes(&input.payload);
                (input.payload.clone(), verify)
            }
        },
        AuditOp::Delete => {
            let deleted = delete_bytes(
                &input.payload,
                input.now,
                input.cap_bytes,
                input.retention_secs,
            );
            (deleted.output, deleted.verify)
        }
    };
    let file_matches = input
        .expect_file
        .as_ref()
        .map(|expected| expected.as_slice() == output.as_slice());
    let accepted = verify.valid && file_matches != Some(false);
    CaseOutcome {
        reason: verify.last_reason,
        output,
        accepted,
        verify,
        file_matches,
    }
}

/// Runs all cases from a corpus file.
pub fn run_corpus_bytes(bytes: &[u8]) -> Result<CorpusReport, CorpusError> {
    let cases = load_corpus(bytes)?;
    Ok(run_cases(&cases))
}

/// Runs a list of loaded cases and compares results and reasons.
pub fn run_cases(cases: &[AuditCase]) -> CorpusReport {
    let mut failures = Vec::new();
    for case in cases {
        let outcome = run_case(case);
        let actual_result = u8::from(!outcome.accepted);
        if actual_result != case.expected_result || outcome.reason != case.expected_reason {
            failures.push(CorpusFailure {
                index: case.index,
                detail: format!(
                    "op={} expected result={} reason={} but got result={} reason={} failures={:?}",
                    case.input.op.as_str(),
                    case.expected_result,
                    case.expected_reason,
                    actual_result,
                    outcome.reason,
                    outcome.verify.failures
                ),
                expected_result: case.expected_result,
                actual_result,
                expected_reason: case.expected_reason,
                actual_reason: outcome.reason,
            });
        }
    }
    CorpusReport {
        total: cases.len(),
        passed: cases.len() - failures.len(),
        failures,
    }
}

/// Encodes cases in the frozen corpus layout for tests and generators.
pub fn encode_corpus(cases: &[AuditCase]) -> Result<Vec<u8>, CborError> {
    let entries: Vec<Value> = cases.iter().map(encode_case).collect();
    encode_canonical(&Value::Array(entries))
}

fn encode_case(case: &AuditCase) -> Value {
    let mut fields = vec![
        (
            Value::Text("now".to_owned()),
            Value::Unsigned(case.input.now),
        ),
        (
            Value::Text("payload".to_owned()),
            Value::Bytes(case.input.payload.clone()),
        ),
        (
            Value::Text("op".to_owned()),
            Value::Text(case.input.op.as_str().to_owned()),
        ),
    ];
    if case.input.op == AuditOp::Append {
        let records = case
            .input
            .records
            .iter()
            .map(|record| {
                decode_canonical(&record.to_cbor()).expect("record encoding is canonical")
            })
            .collect();
        fields.push((Value::Text("records".to_owned()), Value::Array(records)));
    }
    if case.input.cap_bytes != DEFAULT_CAP_BYTES {
        fields.push((
            Value::Text("cap_bytes".to_owned()),
            Value::Unsigned(case.input.cap_bytes),
        ));
    }
    if case.input.retention_secs != DEFAULT_RETENTION_SECS {
        fields.push((
            Value::Text("retention_secs".to_owned()),
            Value::Unsigned(case.input.retention_secs),
        ));
    }
    if let Some(expect_file) = &case.input.expect_file {
        fields.push((
            Value::Text("expect_file".to_owned()),
            Value::Bytes(expect_file.clone()),
        ));
    }
    Value::Array(vec![
        Value::Map(fields),
        Value::Unsigned(u64::from(case.expected_result)),
        Value::Unsigned(u64::from(case.expected_reason)),
    ])
}
