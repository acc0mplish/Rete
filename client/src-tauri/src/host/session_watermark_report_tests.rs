use super::*;

fn watermark_frames(
    rx: &mut rete_link::host::queue::LaneReceiver,
) -> Vec<rete_link::watermark_wire::Frame> {
    let mut frames = Vec::new();
    while let Some(bytes) = rx.try_recv() {
        let message =
            rete_proto::framing::decode_known(&bytes[rete_proto::framing::PREFIX..]).unwrap();
        if let rete_proto::session::HostMsg::ModuleBulk(header) = message
            && header.extension_id == rete_link::watermark_wire::EXTENSION_ID
        {
            let payload = rete_link::watermark_wire::Frame::payload(&header)
                .expect("watermark envelope header");
            frames.push(serde_json::from_slice(payload).expect("watermark json"));
        }
    }
    frames
}

fn report_fields(frame: &rete_link::watermark_wire::Frame) -> (u64, u32, u64, bool, u64, u64, u64) {
    match frame {
        rete_link::watermark_wire::Frame::Report {
            organization,
            display,
            generation,
            applied,
            trace,
            observed_at,
            expires_at,
            ..
        } => (
            *organization,
            *display,
            *generation,
            *applied,
            *trace,
            *observed_at,
            *expires_at,
        ),
        other => panic!("expected report, got {other:?}"),
    }
}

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
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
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

    assert!(watermark_frames(&mut bulk).is_empty());
    session.accepted(3, Some(trace), 100);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    assert_eq!(report_fields(&frames[0]), (2, 3, 1, true, 12, 100, 110));

    session.revoke_policy();
    assert!(session.policy_trace().is_none());
    assert_eq!(
        watermark_frames(&mut bulk),
        vec![rete_link::watermark_wire::Frame::Withdraw {
            display: 3,
            generation: 2,
        }]
    );
    // After revocation there is no configured policy, so late acceptances do
    // not emit per-frame chatter and cannot resurrect an applied proof.
    session.accepted(3, Some(trace), 101);
    assert!(watermark_frames(&mut bulk).is_empty());
    session.end_session();
    assert!(session.policy_trace().is_none());
}

#[test]
fn no_policy_emits_nothing_and_reports_coalesce_until_state_changes() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out, 7, None, 10_000);
    session.accepted(0, None, 100);
    assert!(watermark_frames(&mut bulk).is_empty());

    let policy = WatermarkPolicy::new(2, 7, 12).unwrap();
    session.set_policy(Some(policy));
    session.accepted(0, Some(12), 100);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    assert_eq!(report_fields(&frames[0]), (2, 0, 1, true, 12, 100, 10_100));

    // Same applied state on later frames is coalesced (no per-frame flood).
    for frame in 0..50 {
        session.accepted(0, Some(12), 100 + frame);
    }
    assert!(watermark_frames(&mut bulk).is_empty());

    // Applied -> not applied is a state change and is reported once.
    session.accepted(0, None, 200);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    let (_, display, generation, applied, trace, observed_at, expires_at) =
        report_fields(&frames[0]);
    assert_eq!((display, applied, trace, observed_at, expires_at), (0, false, 0, 200, 10_200));
    assert_eq!(generation, 1);
    session.accepted(0, None, 201);
    assert!(watermark_frames(&mut bulk).is_empty());
    session.set_policy(None);
    assert_eq!(
        watermark_frames(&mut bulk),
        vec![rete_link::watermark_wire::Frame::Withdraw {
            display: 0,
            generation: 2,
        }]
    );
}

#[test]
fn heartbeat_refreshes_observation_without_changing_state() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out, 7, Some(WatermarkPolicy::new(2, 7, 12).unwrap()), 90);
    session.accepted(0, Some(12), 1_000);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    assert_eq!(report_fields(&frames[0]), (2, 0, 1, true, 12, 1_000, 1_090));

    // Re-sent frames in the same state do not extend or emit; the periodic
    // heartbeat does so only after TTL/3 (< TTL/2).
    session.accepted(0, Some(12), 1_001);
    assert!(watermark_frames(&mut bulk).is_empty());
    session.poll(1_029);
    assert!(watermark_frames(&mut bulk).is_empty());
    session.poll(1_030);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    assert_eq!(report_fields(&frames[0]), (2, 0, 1, true, 12, 1_030, 1_120));
    session.poll(1_031);
    assert!(watermark_frames(&mut bulk).is_empty());
}

#[test]
fn queue_full_retries_without_claiming_sent() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out.clone(), 7, Some(WatermarkPolicy::new(2, 7, 12).unwrap()), 1_000);
    // Fill the 32-message bulk queue shared with clipboard traffic.
    for _ in 0..32 {
        out.send(&rete_proto::session::HostMsg::Clipboard {
            text: "filler".into(),
        })
        .unwrap();
    }
    session.accepted(0, Some(12), 100);

    // Free one slot and let the periodic retry enqueue the pending report.
    // (If the failed enqueue had been marked sent, the retry would emit none.)
    let _ = bulk.try_recv().expect("filler frame");
    session.poll(101);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    assert_eq!(report_fields(&frames[0]), (2, 0, 1, true, 12, 101, 1_101));
}

#[test]
fn dropped_withdrawal_is_retried_and_clears_applied() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out.clone(), 7, Some(WatermarkPolicy::new(2, 7, 12).unwrap()), 1_000);
    session.accepted(0, Some(12), 100);
    assert_eq!(watermark_frames(&mut bulk).len(), 1);

    for _ in 0..32 {
        out.send(&rete_proto::session::HostMsg::Clipboard {
            text: "filler".into(),
        })
        .unwrap();
    }
    // Withdrawal cannot be queued because the bulk queue is full.
    session.invalidate(0);

    // Once space exists, the retry sends the withdrawal so the controller
    // cannot keep stale applied proof.
    let _ = bulk.try_recv().expect("filler frame");
    session.poll(200);
    assert_eq!(
        watermark_frames(&mut bulk),
        vec![rete_link::watermark_wire::Frame::Withdraw {
            display: 0,
            generation: 2,
        }]
    );
}

#[test]
fn closed_queue_does_not_panic_or_claim_sent() {
    let (out, control, bulk) = rete_link::host::queue::channel();
    drop(control);
    drop(bulk);
    let session = WatermarkSession::new(out, 7, Some(WatermarkPolicy::new(2, 7, 12).unwrap()), 1_000);
    session.accepted(0, Some(12), 100);
    session.poll(101);
    {
        let state = session.inner.state.lock().unwrap();
        assert!(state.closed);
        assert!(state.links.get(&0).is_some_and(|link| link.pending.is_none() && link.sent.is_none()));
    }
    session.revoke_policy();
    session.end_session();
    assert!(session.policy_trace().is_none());
}

#[test]
fn revoke_wins_over_late_accepted_and_policy_change_withdraws() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let policy = WatermarkPolicy::new(2, 7, 12).unwrap();
    let session = WatermarkSession::new(out, 7, Some(policy), 1_000);
    // Frame was marked under the old policy, then revoke happens before the
    // encoder's late accepted() call is serialized.
    let marked_trace = Some(12);
    session.revoke_policy();
    session.accepted(0, marked_trace, 100);
    assert!(watermark_frames(&mut bulk).is_empty());

    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out, 7, Some(policy), 1_000);
    session.accepted(0, Some(12), 100);
    assert_eq!(watermark_frames(&mut bulk).len(), 1);

    // Changing policy withdraws the old proof under the same lock.
    let next = WatermarkPolicy::new(2, 7, 13).unwrap();
    session.set_policy(Some(next));
    assert_eq!(
        watermark_frames(&mut bulk),
        vec![rete_link::watermark_wire::Frame::Withdraw {
            display: 0,
            generation: 2,
        }]
    );
    // A stale old trace does not match the new policy and reports not applied
    // for the new generation instead of claiming the old mark.
    session.accepted(0, Some(12), 101);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    let (_, _, generation, applied, trace, _, _) = report_fields(&frames[0]);
    assert_eq!((generation, applied, trace), (2, false, 0));
}

#[test]
fn stale_queued_generation_is_rejected_before_publish() {
    let (out, _control, mut bulk) = rete_link::host::queue::channel();
    let session = WatermarkSession::new(out, 7, Some(WatermarkPolicy::new(2, 7, 12).unwrap()), 1_000);
    session.accepted(0, Some(12), 100);
    assert_eq!(watermark_frames(&mut bulk).len(), 1);
    session.invalidate(0);
    assert_eq!(
        watermark_frames(&mut bulk),
        vec![rete_link::watermark_wire::Frame::Withdraw {
            display: 0,
            generation: 2,
        }]
    );
    session.accepted(0, Some(12), 101);
    assert_eq!(watermark_frames(&mut bulk).len(), 1);
    assert_eq!(session.inner.state.lock().unwrap().book.generation(0), Some(2));

    // Inject a stale pending report prepared for generation 1; publication must
    // reject it and publish the current generation instead.
    {
        let mut state = session.inner.state.lock().unwrap();
        state.links.get_mut(&0).unwrap().pending = Some(Desired::Report {
            display: 0,
            generation: 1,
        });
    }
    session.poll(102);
    let frames = watermark_frames(&mut bulk);
    assert_eq!(frames.len(), 1);
    let (_, _, generation, applied, _, _, _) = report_fields(&frames[0]);
    assert_eq!(generation, 2);
    assert!(applied);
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
