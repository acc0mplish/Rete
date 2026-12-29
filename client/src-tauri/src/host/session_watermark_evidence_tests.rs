use super::pipeline::{Session, SyntheticFrame, prepare_samples};
use super::*;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

fn id(value: u32) -> NonZeroU32 {
    NonZeroU32::new(value).unwrap()
}

fn evidence_dir() -> PathBuf {
    let directory = PathBuf::from(
        std::env::var_os("RETE_WATERMARK_EVIDENCE_DIR").expect("set synthetic evidence directory"),
    );
    assert!(directory.is_absolute() && directory.is_dir());
    directory
}

fn approved() -> ApprovedTrace {
    ApprovedTrace::synthetic(id(1), id(1_023_456_789), id(41))
}

#[test]
#[ignore = "requires a fresh external synthetic evidence directory"]
fn export_watermark_evidence() {
    let directory = evidence_dir();
    let trace = approved();
    let (width, height) = (270, 88);
    let frame = SyntheticFrame {
        bytes: [96, 96, 96, 255].repeat(width * height),
        width,
        height,
        stride: width * 4,
    };
    let preview = Preview {
        opted_in: true,
        policy: Policy::Required,
        surface: Surface::SyntheticBgra,
        entitlement: Some(Entitlement::synthetic(
            trace.organization,
            trace.session_reference,
        )),
        source: Source::SyntheticFixture,
        host_capability: Capability::Supported,
        viewer_capability: Capability::Supported,
        capture_protection_required: false,
        capture_protection_supported: false,
    };
    let session = Session {
        organization: trace.organization,
        reference: trace.session_reference,
        trace_number: trace.number,
    };
    let samples = prepare_samples(preview, session, &[trace], frame)
        .unwrap()
        .expect("required synthetic watermark");
    for (name, sample) in [
        ("screen.bgra", samples.screen()),
        ("recording.bgra", samples.recording()),
        ("recognition.bgra", samples.recognition()),
    ] {
        assert_eq!(
            (sample.width, sample.height, sample.stride),
            (width, height, width * 4)
        );
        assert_eq!(sample.bytes.len(), width * height * 4);
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.join(name))
            .unwrap()
            .write_all(sample.bytes)
            .unwrap();
    }
}

#[test]
#[ignore = "requires numbers decoded from the synthetic evidence pixels"]
fn lookup_watermark_evidence() {
    let decoded = fs::read_to_string(evidence_dir().join("decoded.txt")).unwrap();
    let approved = approved();
    let collision = ApprovedTrace::synthetic(id(1), approved.number, id(42));
    let records = [approved, collision];
    let mut lines = decoded.lines();
    for source in ["screen", "recording", "recognition"] {
        let number = lines.next().unwrap().parse::<NonZeroU32>().unwrap();
        for (ledger, organization, may_verify, expected, case) in [
            (&records[..1], 1, true, Some(id(41)), "approved"),
            (&records[..1], 2, true, None, "wrong organization"),
            (&records[..], 1, true, None, "same-organization collision"),
            (&records[..1], 1, false, None, "unauthorized verifier"),
            (&records[..0], 1, true, None, "missing approval"),
        ] {
            let verifier = Verifier {
                organization: id(organization),
                may_verify,
            };
            assert_eq!(
                lookup(ledger, verifier, number),
                expected,
                "{source}: {case}"
            );
        }
    }
    assert!(lines.next().is_none(), "unexpected extra decoded values");
}
