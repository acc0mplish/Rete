use super::*;

#[test]
fn real_encoder_acceptance_issues_report_with_real_proof() {
    let mut book = ApplicationBook::new(10);
    assert!(book.report(1, 100).is_none());
    let report = book.encoded(1, 2, 3, Some(12), 100);
    assert_eq!(report.organization(), 2);
    assert_eq!(report.session_reference(), 3);
    assert_eq!(report.display(), 1);
    assert_eq!(report.generation(), 1);
    assert_eq!(report.frame(), 1);
    assert_eq!(report.trace(), 12);
    assert_eq!(report.observed_at(), 100);
    assert_eq!(report.expires_at(), 110);
    assert!(report.applied());
    assert_eq!(report.proof(), Proof::RealEncoderAccepted);
    assert_eq!(book.report(1, 100), Some(report));
    assert!(report.is_valid_at(100));
    assert!(!report.is_valid_at(110));
}

#[test]
fn not_applied_report_carries_no_watermark_trace() {
    let mut book = ApplicationBook::new(10);
    let report = book.encoded(1, 0, 3, None, 50);
    assert!(!report.applied());
    assert_eq!(report.trace(), 0);
    assert_eq!(report.proof(), Proof::RealEncoderAccepted);
    assert_eq!(book.report(1, 50), Some(report));
    // A trace without an organization cannot claim a mark was applied.
    let report = book.encoded(1, 0, 3, Some(12), 51);
    assert!(!report.applied());
    assert_eq!(report.trace(), 0);
    assert_eq!(report.frame(), 2);
}

#[test]
fn withdraw_on_display_change_encoder_rebuild_and_revocation() {
    let mut book = ApplicationBook::new(100);
    let first = book.encoded(1, 1, 3, Some(12), 0);
    let other = book.encoded(2, 1, 3, Some(12), 0);
    assert!(first.applied() && other.applied());

    assert_eq!(book.withdraw(1), Some((1, 2)));
    assert!(book.report(1, 1).is_none());
    assert_eq!(book.report(2, 1), Some(other));
    // Encoder rebuild withdraws again and advances the generation.
    assert_eq!(book.withdraw(1), Some((1, 3)));
    let next = book.encoded(1, 1, 3, Some(12), 2);
    assert_eq!(next.generation(), 3);

    let withdrawn = book.withdraw_all();
    assert_eq!(withdrawn.len(), 2);
    assert!(book.report(1, 3).is_none());
    assert!(book.report(2, 3).is_none());
    let after_revoke = book.encoded(1, 1, 3, Some(12), 4);
    assert!(after_revoke.generation() > next.generation());

    book.end();
    assert!(book.report(1, 5).is_none());
    let new_session = book.encoded(1, 1, 3, Some(12), 6);
    assert_eq!(new_session.generation(), 1);
}

#[test]
fn session_change_isolates_displays_and_bumps_generation() {
    let mut book = ApplicationBook::new(100);
    let a = book.encoded(1, 1, 3, Some(12), 0);
    let b = book.encoded(2, 2, 9, Some(13), 0);
    assert_eq!((a.organization(), a.session_reference()), (1, 3));
    assert_eq!((b.organization(), b.session_reference()), (2, 9));
    assert_eq!(book.report(1, 0), Some(a));
    assert_eq!(book.report(2, 0), Some(b));

    let changed = book.encoded(1, 1, 4, Some(12), 1);
    assert_eq!(changed.session_reference(), 4);
    assert!(changed.generation() > a.generation());
    assert_eq!(book.report(1, 1), Some(changed));
    assert_eq!(book.report(2, 1), Some(b));
}

#[test]
fn expiry_withdraws_report_and_advances_generation() {
    let mut book = ApplicationBook::new(10);
    let report = book.encoded(1, 1, 3, Some(12), 100);
    assert_eq!(book.report(1, 109), Some(report));
    assert!(book.report(1, 110).is_none());
    let next = book.encoded(1, 1, 3, Some(12), 111);
    assert_eq!(next.frame(), 2);
    assert_eq!(next.generation(), report.generation() + 1);
}

#[test]
fn backward_time_is_rejected() {
    let mut book = ApplicationBook::new(20);
    let report = book.encoded(1, 1, 3, Some(12), 100);
    assert!(book.report(1, 99).is_none());
    // The stale read withdrew the report; a fresh acceptance starts a new generation.
    let next = book.encoded(1, 1, 3, Some(12), 100);
    assert_eq!(next.generation(), report.generation() + 1);
    assert!(!report.is_valid_at(99));
}

#[test]
fn watermark_session_marks_real_frames_and_reports_withdraw_on_revoke() {
    let (out, mut control, _bulk) = rete_link::host::queue::channel();
    let policy = WatermarkPolicy::new(2, 7, 12).unwrap();
    let session = WatermarkSession::new(out, 7, Some(policy), 10);
    let pixels = [10u8, 20, 30, 255].repeat(70 * 21);
    let (marked, trace) = session
        .mark_pixels(&pixels, 70, 21)
        .expect("watermark applied");
    assert_eq!(trace, 12);
    assert_ne!(marked, pixels);
    assert_eq!(&marked[3..4], &[255]);
    // A frame too small for the repeated trace fails closed.
    assert!(session.mark_pixels(&[0; 4], 1, 1).is_none());

    assert!(control.try_recv().is_none());
    session.accepted(3, Some(trace), 100);
    assert!(control.try_recv().is_some());

    session.revoke_policy();
    assert!(session.policy_trace().is_none());
    assert!(control.try_recv().is_some());
    session.accepted(3, None, 101);
    assert!(control.try_recv().is_some());
    session.end_session();
    assert!(session.policy_trace().is_none());
}

#[test]
fn paint_trace_rejects_small_or_translucent_frames_without_changes() {
    let mut small = vec![255; 4 * 4];
    let before = small.clone();
    assert!(!paint_trace(&mut small, 4, 4, 12));
    assert_eq!(small, before);

    let mut translucent = [10u8, 20, 30, 255].repeat(70 * 21);
    translucent[39 * 4 + 3] = 254;
    let before = translucent.clone();
    assert!(!paint_trace(&mut translucent, 70, 21, 12));
    assert_eq!(translucent, before);
}

#[cfg(feature = "session-watermark-preview")]
#[test]
fn preview_receipts_do_not_create_real_application_reports() {
    use std::num::NonZeroU32;

    use crate::host::session_watermark::pipeline::{Session, SyntheticFrame, prepare_samples};
    use crate::host::session_watermark::receipt::ReceiptBook;
    use crate::host::session_watermark::{
        ApprovedTrace, BgraFrame, Capability, Entitlement, Policy, Preview, Source, Surface,
    };

    fn id(value: u32) -> NonZeroU32 {
        NonZeroU32::new(value).unwrap()
    }

    let organization = id(1);
    let session_reference = id(3);
    let preview = Preview {
        opted_in: true,
        policy: Policy::Required,
        entitlement: Some(Entitlement::synthetic(organization, session_reference)),
        source: Source::SyntheticFixture,
        surface: Surface::SyntheticBgra,
        host_capability: Capability::Supported,
        viewer_capability: Capability::Supported,
        capture_protection_required: false,
        capture_protection_supported: false,
    };
    let frame = || [10u8, 20, 30, 255].repeat(70 * 21);
    let mut real = ApplicationBook::new(100);

    let trace = ApprovedTrace::synthetic(organization, id(12), session_reference);
    let mut book = ReceiptBook::new(100);
    let mut bytes = frame();
    let pending = book
        .render(
            1,
            organization,
            session_reference,
            Some(&trace),
            preview,
            BgraFrame {
                bytes: &mut bytes,
                width: 70,
                height: 21,
                stride: 280,
            },
            100,
        )
        .unwrap()
        .unwrap();
    let receipt = book.accept(pending, pending.mark(), 100).unwrap();
    assert_eq!(
        receipt.proof(),
        crate::host::session_watermark::receipt::Proof::PreviewEncoderAccepted
    );
    assert!(real.report(1, 100).is_none());

    let trace = ApprovedTrace::synthetic(organization, id(12), session_reference);
    let samples = prepare_samples(
        preview,
        Session {
            organization,
            reference: session_reference,
            trace_number: id(12),
        },
        &[trace],
        SyntheticFrame {
            bytes: frame(),
            width: 70,
            height: 21,
            stride: 280,
        },
    )
    .unwrap();
    assert!(samples.is_some());
    assert!(real.report(1, 100).is_none());

    let report = real.encoded(1, 1, 3, Some(12), 100);
    assert_eq!(report.proof(), Proof::RealEncoderAccepted);
    assert_ne!(
        format!("{:?}", report.proof()),
        format!("{:?}", receipt.proof())
    );
}
