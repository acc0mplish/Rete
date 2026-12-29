use std::{sync::Barrier, thread};

use super::super::tests::fixture;
use super::*;

#[test]
fn bounded_slot_rejects_full_and_stale_tickets() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    admission
        .replace_inputs(Some(evidence), Some(false), Some(true))
        .unwrap();
    let cancelled = admission.enqueue(10).unwrap();
    assert!(matches!(
        admission.enqueue(10),
        Err(SyntheticObserverError::Full)
    ));
    assert!(admission.cancel(&cancelled));
    let next = admission.enqueue(11).unwrap();
    assert!(!admission.cancel(&cancelled));
    assert_eq!(admission.consume(&cancelled, 12), Ok(None));
    assert!(admission.consume(&next, 12).unwrap().is_some());
    assert_eq!(admission.consume(&next, 12), Ok(None));
}

#[test]
fn closing_discards_pending_work() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    admission
        .replace_inputs(Some(evidence), Some(false), Some(true))
        .unwrap();
    let request = admission.enqueue(10).unwrap();
    admission.close();
    assert_eq!(
        admission.consume(&request, 11),
        Err(SyntheticObserverError::Closed)
    );
    assert!(matches!(
        admission.enqueue(11),
        Err(SyntheticObserverError::Closed)
    ));
    assert!(!admission.cancel(&request));
}

#[test]
fn competing_consumers_start_once() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    admission
        .replace_inputs(Some(evidence), Some(false), Some(true))
        .unwrap();
    let request = admission.enqueue(10).unwrap();
    let ready = Barrier::new(2);
    let consume = || {
        ready.wait();
        admission.consume(&request, 11).unwrap().is_some()
    };
    let (first, second) = thread::scope(|scope| {
        let other = scope.spawn(&consume);
        (consume(), other.join().unwrap())
    });
    assert_ne!(first, second);
}

#[test]
fn cancellation_and_consumption_have_one_winner() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    admission
        .replace_inputs(Some(evidence), Some(false), Some(true))
        .unwrap();
    let request = admission.enqueue(10).unwrap();
    let ready = Barrier::new(2);
    let (started, cancelled) = thread::scope(|scope| {
        let consumer = scope.spawn(|| {
            ready.wait();
            admission.consume(&request, 11).unwrap().is_some()
        });
        ready.wait();
        let cancelled = admission.cancel(&request);
        (consumer.join().unwrap(), cancelled)
    });
    assert_ne!(started, cancelled);
    assert_eq!(admission.consume(&request, 11), Ok(None));
}
