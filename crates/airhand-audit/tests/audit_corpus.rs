//! E-06 audit corpus execution and loader validation tests.

mod common;

use airhand_audit::cbor::{Value, decode_canonical, encode_canonical};
use airhand_audit::corpus::{
    AuditCase, AuditCaseInput, AuditOp, CorpusError, encode_corpus, load_corpus, run_case,
    run_cases, run_corpus_bytes,
};
use airhand_audit::record::AuditRecord;
use airhand_audit::{CborError, NO_REASON, ZERO_HASH};

const CORPUS_BYTES: &[u8] = include_bytes!("../fixtures/audit_corpus.cbor");

/// Independent Python-derived vector for a single record:
/// timestamp 1_700_000_000, event 0, module "terminal", reason 4, peer 0x11*16,
/// session 0x22*16, empty summary, zero previous hash.
const VECTOR_CBOR_HEX: &str = "891a6553f10000687465726d696e616c045011111111111111111111111111111111502222222222222222222222222222222240582000000000000000000000000000000000000000000000000000000000000000005820f1af3bc362aec4080ae411db407f78d3fcf9991a353f948d6c3f0ff4976612d1";
const VECTOR_HASH_HEX: &str = "f1af3bc362aec4080ae411db407f78d3fcf9991a353f948d6c3f0ff4976612d1";

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn from_hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
        .collect()
}

#[test]
fn independent_known_record_bytes_and_hash_match() {
    let record = AuditRecord::chained(
        ZERO_HASH,
        1_700_000_000,
        0,
        "terminal",
        4,
        [0x11; 16],
        [0x22; 16],
        Vec::new(),
    );
    assert_eq!(hex(&record.to_cbor()), VECTOR_CBOR_HEX);
    assert_eq!(hex(&record.hash), VECTOR_HASH_HEX);
    let decoded = AuditRecord::from_cbor(&from_hex(VECTOR_CBOR_HEX)).unwrap();
    assert_eq!(decoded, record);
}

#[test]
fn e06_fixture_corpus_cases_all_pass() {
    let cases = load_corpus(CORPUS_BYTES).expect("fixture corpus loads");
    assert_eq!(cases.len(), 59);
    let report = run_corpus_bytes(CORPUS_BYTES).expect("fixture corpus runs");
    assert_eq!(report.total, 59);
    assert_eq!(report.passed, 59, "failures: {:#?}", report.failures);
    assert!(report.all_passed());

    // Every case that supplies expect_file must have produced that exact file.
    for case in &cases {
        let outcome = run_case(case);
        if case.input.expect_file.is_some() {
            assert_eq!(
                outcome.file_matches,
                Some(true),
                "case {} expect_file mismatch",
                case.index
            );
            assert_eq!(outcome.output, case.input.expect_file.clone().unwrap());
        }
    }
}

#[test]
fn fixture_contains_required_e06_coverage_groups() {
    let cases = load_corpus(CORPUS_BYTES).unwrap();
    let ops = |want: AuditOp| cases.iter().filter(|case| case.input.op == want).count();
    assert!(ops(AuditOp::Verify) >= 25);
    assert!(ops(AuditOp::Recover) >= 5);
    assert!(ops(AuditOp::Append) >= 9);
    assert!(ops(AuditOp::Delete) >= 12);
    // Required E-06 rows: empty, no anchor, anchor shared tip, anchor hash link,
    // anchor-only, anchor position, duplicate anchor, internal violation,
    // partial tail, local event, expiration, capacity, both triggers.
    assert!(cases.iter().any(|case| case.expected_result == 1));
    assert!(
        cases
            .iter()
            .any(|case| case.expected_result == 0 && case.expected_reason == NO_REASON)
    );
    assert!(cases.iter().any(|case| case.input.cap_bytes != 67_108_864));
    assert!(
        cases
            .iter()
            .any(|case| case.input.op == AuditOp::Delete && case.input.expect_file.is_some())
    );
}

fn corpus_with_map(entries: Vec<Value>) -> Vec<u8> {
    encode_canonical(&Value::Array(entries)).unwrap()
}

fn entry(map: Value, expected_result: u8, expected_reason: u8) -> Value {
    Value::Array(vec![
        map,
        Value::Unsigned(u64::from(expected_result)),
        Value::Unsigned(u64::from(expected_reason)),
    ])
}

fn simple_map(fields: Vec<(&str, Value)>) -> Value {
    Value::Map(
        fields
            .into_iter()
            .map(|(key, value)| (Value::Text(key.to_owned()), value))
            .collect(),
    )
}

#[test]
fn loader_rejects_unknown_keys_and_wrong_required_types() {
    let unknown = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
            ("surprise", Value::Unsigned(1)),
        ]),
        0,
        255,
    )]);
    let error = load_corpus(&unknown).unwrap_err();
    assert!(matches!(error, CorpusError::Entry { index: 0, .. }));
    assert!(error.to_string().contains("unknown input state key"));

    let missing_payload = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("op", Value::Text("verify".to_owned())),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&missing_payload).is_err());

    let wrong_now_type = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Text("1".to_owned())),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&wrong_now_type).is_err());

    let bad_ignored_type = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
            ("org_id", Value::Bytes(vec![0u8; 15])),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&bad_ignored_type).is_err());

    let bad_last_versions = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
            (
                "last_versions",
                Value::Map(vec![(Value::Bytes(vec![0u8; 15]), Value::Unsigned(1))]),
            ),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&bad_last_versions).is_err());
}

#[test]
fn loader_enforces_op_records_rules_and_expected_result_domain() {
    let record = AuditRecord::chained(ZERO_HASH, 1, 0, "terminal", 4, [1; 16], [2; 16], Vec::new());
    let record_value = decode_canonical(&record.to_cbor()).unwrap();

    let records_on_verify = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
            ("records", Value::Array(vec![])),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&records_on_verify).is_err());

    let append_missing_records = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("append".to_owned())),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&append_missing_records).is_err());

    let append_ok = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("append".to_owned())),
            ("records", Value::Array(vec![record_value.clone()])),
        ]),
        0,
        255,
    )]);
    assert_eq!(load_corpus(&append_ok).unwrap().len(), 1);

    let bad_record = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("append".to_owned())),
            ("records", Value::Array(vec![Value::Array(vec![])])),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&bad_record).is_err());

    let bad_op = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("truncate".to_owned())),
        ]),
        0,
        255,
    )]);
    assert!(load_corpus(&bad_op).is_err());

    let bad_result = corpus_with_map(vec![entry(
        simple_map(vec![
            ("now", Value::Unsigned(1)),
            ("payload", Value::Bytes(Vec::new())),
            ("op", Value::Text("verify".to_owned())),
        ]),
        2,
        255,
    )]);
    assert!(load_corpus(&bad_result).is_err());
}

#[test]
fn canonical_cbor_rules_reject_trailing_bytes_duplicates_and_bad_order() {
    let mut trailing = CORPUS_BYTES.to_vec();
    trailing.push(0);
    assert!(matches!(
        load_corpus(&trailing),
        Err(CorpusError::Cbor(CborError::TrailingBytes))
    ));

    // Duplicate "now" key; canonical decoder must reject before schema checks.
    let duplicate_key = [
        0x81, 0x83, 0xa2, 0x63, b'n', b'o', b'w', 0x01, 0x63, b'n', b'o', b'w', 0x01, 0x00, 0x18,
        0xff,
    ];
    assert!(matches!(
        load_corpus(&duplicate_key),
        Err(CorpusError::Cbor(CborError::DuplicateMapKey))
    ));

    // Wrong canonical key order: "now" (encoded length 4) before "op" (3).
    let wrong_order = [
        0x81, 0x83, 0xa3, 0x63, b'n', b'o', b'w', 0x01, 0x62, b'o', b'p', 0x66, b'v', b'e', b'r',
        b'i', b'f', b'y', 0x67, b'p', b'a', b'y', b'l', b'o', b'a', b'd', 0x40, 0x00, 0x18, 0xff,
    ];
    assert!(matches!(
        load_corpus(&wrong_order),
        Err(CorpusError::Cbor(CborError::MapKeyOrder))
    ));

    // Non-minimal integer encoding of expected result 0.
    let non_minimal = [
        0x81, 0x83, 0xa3, 0x62, b'o', b'p', 0x66, b'v', b'e', b'r', b'i', b'f', b'y', 0x63, b'n',
        b'o', b'w', 0x01, 0x67, b'p', b'a', b'y', b'l', b'o', b'a', b'd', 0x40, 0x18, 0x00, 0x18,
        0xff,
    ];
    assert!(matches!(
        load_corpus(&non_minimal),
        Err(CorpusError::Cbor(CborError::NonCanonical(_)))
    ));
}

#[test]
fn expect_file_mismatch_reports_corpus_failure() {
    let case = AuditCase {
        index: 3,
        input: AuditCaseInput {
            now: 100,
            payload: Vec::new(),
            op: AuditOp::Verify,
            records: Vec::new(),
            cap_bytes: 67_108_864,
            retention_secs: 2_592_000,
            expect_file: Some(vec![0x00]),
        },
        expected_result: 0,
        expected_reason: 255,
    };
    let report = run_cases(&[case]);
    assert_eq!(report.total, 1);
    assert_eq!(report.passed, 0);
    assert_eq!(report.failures.len(), 1);
    assert_eq!(report.failures[0].actual_result, 1);
    assert_eq!(report.failures[0].actual_reason, 255);
    assert_eq!(report.failures[0].index, 3);
}

#[test]
fn encode_corpus_round_trips_through_loader() {
    let cases = load_corpus(CORPUS_BYTES).unwrap();
    let subset: Vec<AuditCase> = cases.into_iter().take(6).collect();
    let encoded = encode_corpus(&subset).unwrap();
    let decoded = load_corpus(&encoded).unwrap();
    assert_eq!(decoded.len(), subset.len());
    for (left, right) in subset.iter().zip(decoded.iter()) {
        assert_eq!(left.input.payload, right.input.payload);
        assert_eq!(left.input.op, right.input.op);
        assert_eq!(left.input.now, right.input.now);
        assert_eq!(left.expected_result, right.expected_result);
        assert_eq!(left.expected_reason, right.expected_reason);
    }
}
