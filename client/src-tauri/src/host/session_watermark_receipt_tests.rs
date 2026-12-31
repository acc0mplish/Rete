use super::super::pipeline::{Session, SyntheticFrame, prepare_samples};
use super::super::tests::policy_tests::{PREVIEW, id};
use super::super::*;
use super::*;

fn frame() -> Vec<u8> {
    [10, 20, 30, 255].repeat(70 * 21)
}

fn render(
    book: &mut ReceiptBook,
    display: u32,
    session: u32,
    preview: Preview,
    now: u64,
) -> Result<Option<Pending>, Blocked> {
    let organization = if session == 9 { id(2) } else { id(1) };
    let preview = Preview {
        entitlement: Some(Entitlement::synthetic(organization, id(session))),
        ..preview
    };
    let trace = ApprovedTrace::synthetic(organization, id(12), id(session));
    let mut bytes = frame();
    book.render(
        id(display),
        organization,
        id(session),
        Some(&trace),
        preview,
        BgraFrame {
            bytes: &mut bytes,
            width: 70,
            height: 21,
            stride: 280,
        },
        now,
    )
}

#[test]
fn receipt_is_issued_only_after_matching_encoder_acceptance() {
    let mut book = ReceiptBook::new(10);
    let pending = render(&mut book, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let mark = pending.mark();
    assert_eq!(mark, FrameMark { display: id(1), frame: 1, generation: 1, book: mark.book });
    assert!(book.receipt(id(1), 100).is_none());
    assert_eq!(book.accept(pending, FrameMark { frame: 2, ..mark }, 100), None);
    let mut book = ReceiptBook::new(10);
    let pending = render(&mut book, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let wrong = FrameMark { frame: 9, ..pending.mark() };
    assert_eq!(book.accept(pending, wrong, 100), None);
    assert!(book.receipt(id(1), 100).is_none());

    let mut book = ReceiptBook::new(10);
    let pending = render(&mut book, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let receipt = book.accept(pending, pending.mark(), 105).unwrap();
    assert_eq!(receipt.organization(), id(1));
    assert_eq!(receipt.session_reference(), id(3));
    assert_eq!(receipt.display(), id(1));
    assert_eq!(receipt.frame(), 1);
    assert_eq!(receipt.generation(), 1);
    assert_eq!(receipt.issued_at(), 100);
    assert_eq!(receipt.expires_at(), 110);
    assert_eq!(receipt.proof(), Proof::PreviewEncoderAccepted);
    assert_eq!(book.receipt(id(1), 105), Some(receipt));
    assert_eq!(book.accept(pending, pending.mark(), 105), None);
}

#[test]
fn preview_helpers_do_not_create_receipts() {
    let mut book = ReceiptBook::new(10);
    let trace = ApprovedTrace::synthetic(id(1), id(12), id(3));
    let session = Session {
        organization: id(1),
        reference: id(3),
        trace_number: id(12),
    };
    let input = SyntheticFrame {
        bytes: frame(),
        width: 70,
        height: 21,
        stride: 280,
    };
    assert!(prepare_samples(PREVIEW, session, &[trace], input).unwrap().is_some());
    assert!(book.receipt(id(1), 0).is_none());
    book.invalidate_all();
    assert!(book.receipt(id(1), 0).is_none());
}

#[test]
fn encoder_rejection_and_pending_expiry_issue_no_receipt() {
    let mut book = ReceiptBook::new(5);
    let pending = render(&mut book, 1, 3, PREVIEW, 10).unwrap().unwrap();
    assert!(!pending.is_valid_at(15));
    assert_eq!(book.accept(pending, pending.mark(), 15), None);
    assert!(book.receipt(id(1), 10).is_none());

    let pending = render(&mut book, 1, 3, PREVIEW, 20).unwrap().unwrap();
    book.discard(pending);
    assert_eq!(book.accept(pending, pending.mark(), 20), None);
    assert!(book.receipt(id(1), 20).is_none());
}

#[test]
fn invalidated_pending_claim_cannot_be_accepted_later() {
    let mut book = ReceiptBook::new(100);
    let first = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let second = render(&mut book, 1, 3, PREVIEW, 1).unwrap().unwrap();
    assert_eq!(second.mark().frame, 2);
    assert_eq!(book.accept(first, first.mark(), 2), None);
    assert_eq!(book.accept(second, second.mark(), 2), Some(HostReceipt {
        organization: id(1),
        session_reference: id(3),
        display: id(1),
        frame: 2,
        generation: second.mark().generation,
        issued_at: 1,
        expires_at: 101,
        proof: Proof::PreviewEncoderAccepted,
    }));
}

#[test]
fn receipts_are_tracked_per_display_independently() {
    let mut book = ReceiptBook::new(50);
    let a = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let b = render(&mut book, 2, 3, PREVIEW, 0).unwrap().unwrap();
    let ra = book.accept(a, a.mark(), 0).unwrap();
    let rb = book.accept(b, b.mark(), 0).unwrap();
    assert_eq!((ra.display(), rb.display()), (id(1), id(2)));
    book.invalidate(id(1));
    assert!(book.receipt(id(1), 1).is_none());
    assert_eq!(book.receipt(id(2), 1), Some(rb));
}

#[test]
fn newer_render_generation_and_session_change_invalidate_old_proof() {
    let mut book = ReceiptBook::new(100);
    let pending = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let old = book.accept(pending, pending.mark(), 1).unwrap();
    let next = render(&mut book, 1, 3, PREVIEW, 2).unwrap().unwrap();
    assert!(book.receipt(id(1), 2).is_none());
    let new = book.accept(next, next.mark(), 3).unwrap();
    assert_eq!((new.frame(), new.generation()), (2, old.generation()));
    assert_ne!(new, old);

    let stale = render(&mut book, 1, 3, PREVIEW, 4).unwrap().unwrap();
    let other = render(&mut book, 1, 4, PREVIEW, 5).unwrap().unwrap();
    assert_eq!(other.mark().generation, stale.mark().generation + 1);
    assert_eq!(book.accept(stale, stale.mark(), 6), None);
    let changed = book.accept(other, other.mark(), 6).unwrap();
    assert_eq!(changed.session_reference(), id(4));
    assert!(book.receipt(id(1), 6).is_some());

    book.invalidate(id(1));
    assert!(book.receipt(id(1), 6).is_none());
}

#[test]
fn session_change_between_displays_does_not_mix_receipts() {
    let mut book = ReceiptBook::new(100);
    let first = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let second = render(&mut book, 2, 4, PREVIEW, 0).unwrap().unwrap();
    let r1 = book.accept(first, first.mark(), 0).unwrap();
    let r2 = book.accept(second, second.mark(), 0).unwrap();
    assert_eq!(r1.session_reference(), id(3));
    assert_eq!(r2.session_reference(), id(4));
    assert_eq!(book.receipt(id(1), 0), Some(r1));
    assert_eq!(book.receipt(id(2), 0), Some(r2));
}

#[test]
fn failed_and_inactive_renders_invalidate_existing_receipts() {
    let mut book = ReceiptBook::new(100);
    let pending = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let receipt = book.accept(pending, pending.mark(), 0).unwrap();
    let blocked = render(
        &mut book,
        1,
        3,
        Preview { opted_in: false, ..PREVIEW },
        1,
    );
    assert_eq!(blocked.err(), Some(Blocked::RuntimeOptInRequired));
    assert!(book.receipt(id(1), 1).is_none());

    let pending = render(&mut book, 1, 3, PREVIEW, 2).unwrap().unwrap();
    book.accept(pending, pending.mark(), 2).unwrap();
    let inactive = render(
        &mut book,
        1,
        3,
        Preview { policy: Policy::Disabled, ..PREVIEW },
        3,
    );
    assert!(matches!(inactive, Ok(None)));
    assert!(book.receipt(id(1), 3).is_none());
    assert!(receipt.is_valid_at(3));
}

#[test]
fn expiry_is_checked_for_receipts_and_generation_advances() {
    let mut book = ReceiptBook::new(10);
    let pending = render(&mut book, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let receipt = book.accept(pending, pending.mark(), 100).unwrap();
    assert_eq!(book.receipt(id(1), 109), Some(receipt));
    assert!(book.receipt(id(1), 110).is_none());
    assert!(book.receipt(id(1), 111).is_none());
    let next = render(&mut book, 1, 3, PREVIEW, 112).unwrap().unwrap();
    assert_eq!(next.mark().generation, receipt.generation() + 1);
}

#[test]
fn second_organization_session_validation_rejects_mismatched_acceptance() {
    let mut book = ReceiptBook::new(100);
    let pending = render(&mut book, 1, 9, PREVIEW, 0).unwrap().unwrap();
    assert_eq!(pending.organization(), id(2));
    assert_eq!(pending.session_reference(), id(9));
    let other = FrameMark { display: id(2), ..pending.mark() };
    assert_eq!(book.accept(pending, other, 1), None);
    let receipt = book.accept(pending, pending.mark(), 1).unwrap();
    assert_eq!(receipt.organization(), id(2));
    assert_eq!(receipt.session_reference(), id(9));
}

#[test]
fn stale_acceptance_does_not_consume_newer_pending() {
    let mut book = ReceiptBook::new(100);
    let first = render(&mut book, 1, 3, PREVIEW, 0).unwrap().unwrap();
    let second = render(&mut book, 1, 3, PREVIEW, 1).unwrap().unwrap();
    let wrong = FrameMark { frame: 1, ..second.mark() };
    assert_eq!(book.accept(second, wrong, 2), None);
    assert_eq!(book.accept(first, first.mark(), 2), None);
    let receipt = book.accept(second, second.mark(), 2).unwrap();
    assert_eq!(receipt.frame(), 2);
    assert_eq!(receipt.proof(), Proof::PreviewEncoderAccepted);
}

#[test]
fn backward_time_is_rejected() {
    let mut book = ReceiptBook::new(20);
    let pending = render(&mut book, 1, 3, PREVIEW, 100).unwrap().unwrap();
    assert!(!pending.is_valid_at(99));
    assert_eq!(book.accept(pending, pending.mark(), 99), None);
    assert!(book.receipt(id(1), 99).is_none());
    let receipt = book.accept(pending, pending.mark(), 100).unwrap();
    assert!(!receipt.is_valid_at(99));
    assert_eq!(book.receipt(id(1), 100), Some(receipt));
    assert!(book.receipt(id(1), 99).is_none());
    let next = render(&mut book, 1, 3, PREVIEW, 90).unwrap().unwrap();
    assert_eq!(next.mark().generation, receipt.generation() + 1);
}

#[test]
fn independent_books_issue_distinct_marks_and_reject_cross_book_ack() {
    let mut first = ReceiptBook::new(10);
    let mut second = ReceiptBook::new(10);
    let p1 = render(&mut first, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let p2 = render(&mut second, 1, 3, PREVIEW, 100).unwrap().unwrap();
    let (m1, m2) = (p1.mark(), p2.mark());
    assert_eq!(
        (m1.display, m1.frame, m1.generation),
        (m2.display, m2.frame, m2.generation)
    );
    assert_eq!((m1.display, m1.frame, m1.generation), (id(1), 1, 1));
    assert_ne!(m1, m2);
    assert_ne!(m1.book, m2.book);
    assert_eq!(second.accept(p1, m1, 105), None);
    assert_eq!(first.accept(p2, m2, 105), None);
    assert!(first.receipt(id(1), 105).is_none());
    assert!(second.receipt(id(1), 105).is_none());
    let r1 = first.accept(p1, m1, 105).unwrap();
    let r2 = second.accept(p2, m2, 105).unwrap();
    assert_eq!(r1.proof(), Proof::PreviewEncoderAccepted);
    assert_eq!(r2.proof(), Proof::PreviewEncoderAccepted);
    assert_eq!(first.receipt(id(1), 105), Some(r1));
    assert_eq!(second.receipt(id(1), 105), Some(r2));
    assert!(r1.is_valid_at(105) && r2.is_valid_at(105));
}
