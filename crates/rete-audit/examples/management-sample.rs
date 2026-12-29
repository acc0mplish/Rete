//! Emits fixed synthetic management audit records as a JSON array.

use rete_audit::record::{aggregate_summary, parse_aggregate_summary};
use rete_audit::{
    AuditEventValue, AuditRecord, NO_REASON, ReasonCode, ZERO_HASH, append_bytes, verify_bytes,
};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    use AuditEventValue::*;

    let samples = [
        (SessionStart, "core.link", NO_REASON),
        (FilePortSummary, "files.manager", NO_REASON),
        (PolicyApplied, "policy.org", NO_REASON),
        (ModuleDenied, "terminal", ReasonCode::PolicyDenied as u8),
        (SessionEnd, "core.link", NO_REASON),
    ];
    let mut records = Vec::new();
    let mut previous = ZERO_HASH;
    for (index, (event, module, reason)) in samples.into_iter().cycle().take(35).enumerate() {
        let local = event == PolicyApplied;
        let summary = if event == FilePortSummary {
            aggregate_summary(42, 2)
        } else {
            Vec::new()
        };
        let record = AuditRecord::chained(
            previous,
            1_700_000_000 + index as u64,
            event.as_u8(),
            module,
            reason,
            [if local { 0 } else { 0x11 }; 16],
            [if local { 0 } else { 0x22 }; 16],
            summary,
        );
        previous = record.hash;
        records.push(record);
    }

    let log = append_bytes(&[], &records)?;
    assert!(log.verify.valid);
    assert_eq!(log.verify.complete_frames, records.len());
    let interrupted = verify_bytes(&log.output[..log.output.len() - 1]);
    assert!(!interrupted.valid && interrupted.partial_tail_start.is_some());

    // All strings are fixed module IDs, hex, or numeric JSON literals.
    println!("[");
    for (index, record) in records.iter().enumerate() {
        let summary = if record.summary.is_empty() {
            "null".to_owned()
        } else {
            let (bytes, seconds) = parse_aggregate_summary(&record.summary).expect("file summary");
            format!("[{bytes},{seconds}]")
        };
        println!(
            concat!(
                "{{\"timestamp\":{},\"event\":{},\"module\":\"{}\",\"reason\":{},",
                "\"peer\":\"{}\",\"session\":\"{}\",\"summary\":{},\"previous\":\"{}\",\"hash\":\"{}\"}}{}"
            ),
            record.timestamp,
            record.event,
            record.module,
            record.reason,
            hex(&record.peer_device),
            hex(&record.session_id),
            summary,
            hex(&record.prev_hash),
            hex(&record.hash),
            if index + 1 == records.len() { "" } else { "," },
        );
    }
    println!("]");
    Ok(())
}
