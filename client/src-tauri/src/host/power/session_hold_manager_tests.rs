use std::cell::{Cell, RefCell};
use std::rc::Rc;

use super::{
    Access, Availability, Binding, HostPowerStatus, Manager, Phase, RequestError, SessionHold,
    Status,
};

const BINDING: Binding = Binding {
    owner_epoch: 1,
    device_id: 2,
    connection_epoch: 3,
};

#[derive(Default)]
struct Fake {
    acquires: usize,
    attempts: usize,
    fail: bool,
    drops: Rc<Cell<usize>>,
}

struct FakeHold {
    drops: Rc<Cell<usize>>,
}

impl Drop for FakeHold {
    fn drop(&mut self) {
        self.drops.set(self.drops.get() + 1);
    }
}

impl Fake {
    fn acquire(&mut self) -> Option<FakeHold> {
        self.attempts += 1;
        if self.fail {
            return None;
        }
        self.acquires += 1;
        Some(FakeHold {
            drops: self.drops.clone(),
        })
    }
}

type Backend = Rc<RefCell<Fake>>;
type Acquire = Box<dyn FnMut() -> Option<FakeHold>>;
type Make = Box<dyn FnMut(Binding) -> SessionHold<FakeHold, Acquire>>;
type Report = Box<dyn FnMut(&Status)>;
type Power = Box<dyn Fn() -> HostPowerStatus>;
type FakeManager = Manager<FakeHold, Acquire, Make, Report, Power>;

fn fake_backend() -> Backend {
    Rc::new(RefCell::new(Fake::default()))
}

fn drops(backend: &Backend) -> usize {
    backend.borrow().drops.get()
}

fn fake_manager(
    backend: Backend,
    supported: bool,
) -> (FakeManager, Rc<RefCell<Vec<Status>>>, Rc<RefCell<HostPowerStatus>>) {
    let events = Rc::new(RefCell::new(Vec::new()));
    let power = Rc::new(RefCell::new(HostPowerStatus {
        on_ac: Some(false),
        prevent_sleep: true,
    }));
    let make_backend = backend;
    let make: Make = Box::new(move |binding| {
        let inner = make_backend.clone();
        SessionHold::new(
            binding,
            Box::new(move || inner.borrow_mut().acquire()) as Acquire,
        )
    });
    let seen = events.clone();
    let report: Report = Box::new(move |status| seen.borrow_mut().push(*status));
    let current = power.clone();
    let provider: Power = Box::new(move || *current.borrow());
    let manager = Manager::new(make, supported, provider, report);
    (manager, events, power)
}

#[test]
fn approved_request_acquires_and_reports_live_status() {
    let backend = fake_backend();
    let (mut manager, events, _) = fake_manager(backend.clone(), true);
    assert_eq!(manager.status().availability, Availability::Disconnected);
    assert_eq!(manager.request(BINDING), Err(RequestError::StaleBinding));
    assert!(manager.update(BINDING, Access::Allowed));
    assert_eq!(backend.borrow().acquires, 0, "allow alone never acquires");

    assert_eq!(manager.request(BINDING), Ok(()));
    assert_eq!(manager.request(BINDING), Ok(()));
    assert_eq!(backend.borrow().acquires, 1);
    assert!(manager.is_held());
    assert_eq!(manager.status().phase, Phase::Held);

    assert!(manager.release(BINDING));
    assert!(manager.release(BINDING));
    assert_eq!(drops(&backend), 1);
    assert_eq!(manager.status().phase, Phase::Idle);
    let seen: Vec<_> = events
        .borrow()
        .iter()
        .map(|status| (status.availability, status.phase))
        .collect();
    assert_eq!(
        seen,
        [
            (Availability::Allowed, Phase::Idle),
            (Availability::Allowed, Phase::Held),
            (Availability::Allowed, Phase::Idle),
        ]
    );
}

#[test]
fn replacement_releases_old_hold_and_rejects_stale_bindings() {
    for replacement in [
        Binding {
            owner_epoch: 5,
            ..BINDING
        },
        Binding {
            device_id: 6,
            ..BINDING
        },
        Binding {
            connection_epoch: 7,
            ..BINDING
        },
    ] {
        let backend = fake_backend();
        let (mut manager, _, _) = fake_manager(backend.clone(), true);
        assert!(manager.update(BINDING, Access::Allowed));
        assert_eq!(manager.request(BINDING), Ok(()));
        assert_eq!(manager.request(replacement), Err(RequestError::StaleBinding));
        assert!(!manager.release(replacement));
        assert_eq!(drops(&backend), 0);

        assert!(manager.update(replacement, Access::Allowed));
        assert_eq!(drops(&backend), 1, "replacement releases the old hold");
        assert_eq!(manager.status().binding, Some(replacement));
        assert_eq!(manager.status().phase, Phase::Idle);

        assert!(!manager.update(BINDING, Access::Allowed));
        assert_eq!(manager.request(BINDING), Err(RequestError::StaleBinding));
        assert!(!manager.release(BINDING));
        assert_eq!(manager.request(replacement), Ok(()));
        assert_eq!(backend.borrow().acquires, 2);
        manager.end();
        assert_eq!(drops(&backend), 2);
    }
}

#[test]
fn revoke_is_terminal_for_the_binding_and_releases() {
    let backend = fake_backend();
    let (mut manager, _, _) = fake_manager(backend.clone(), true);
    assert!(manager.update(BINDING, Access::Allowed));
    assert_eq!(manager.request(BINDING), Ok(()));
    assert!(manager.update(BINDING, Access::Revoked));
    assert_eq!(drops(&backend), 1);
    assert_eq!(manager.status().availability, Availability::Revoked);
    assert_eq!(manager.status().phase, Phase::Idle);
    assert_eq!(manager.request(BINDING), Err(RequestError::Unavailable));
    assert!(!manager.update(BINDING, Access::Allowed));
    assert_eq!(manager.request(BINDING), Err(RequestError::Unavailable));
    assert_eq!(backend.borrow().acquires, 1);

    let fresh = Binding {
        connection_epoch: 8,
        ..BINDING
    };
    assert!(manager.update(fresh, Access::Allowed));
    assert_eq!(manager.request(fresh), Ok(()));
    assert_eq!(backend.borrow().acquires, 2);
}

#[test]
fn denial_exclusion_and_unsupported_release_and_clear_phase() {
    for (access, availability, error) in [
        (Access::Denied, Availability::Denied, RequestError::Unavailable),
        (Access::Excluded, Availability::Excluded, RequestError::Unavailable),
        (Access::Unsupported, Availability::Unsupported, RequestError::Unsupported),
    ] {
        let backend = fake_backend();
        let (mut manager, _, _) = fake_manager(backend.clone(), true);
        assert!(manager.update(BINDING, Access::Allowed));
        assert_eq!(manager.request(BINDING), Ok(()));
        assert!(manager.update(BINDING, access));
        assert_eq!(drops(&backend), 1);
        assert_eq!(manager.status().availability, availability);
        assert_eq!(manager.status().phase, Phase::Idle);
        assert_eq!(manager.request(BINDING), Err(error));
    }
}

#[test]
fn unsupported_host_never_touches_the_backend() {
    let backend = fake_backend();
    let (mut manager, _, _) = fake_manager(backend.clone(), false);
    assert_eq!(manager.status().availability, Availability::Unsupported);
    assert!(manager.update(BINDING, Access::Allowed));
    assert_eq!(manager.status().availability, Availability::Unsupported);
    assert_eq!(manager.request(BINDING), Err(RequestError::Unsupported));
    assert_eq!(manager.request(BINDING), Err(RequestError::Unsupported));
    assert_eq!(backend.borrow().attempts, 0);
    assert_eq!(backend.borrow().acquires, 0);
    assert!(manager.update(BINDING, Access::Revoked));
    assert_eq!(manager.status().availability, Availability::Unsupported);
}

#[test]
fn acquisition_errors_report_failure_and_allow_retry_or_release() {
    let backend = fake_backend();
    let (mut manager, events, _) = fake_manager(backend.clone(), true);
    backend.borrow_mut().fail = true;
    assert!(manager.update(BINDING, Access::Allowed));
    assert_eq!(manager.request(BINDING), Err(RequestError::AcquireFailed));
    assert_eq!(backend.borrow().attempts, 1);
    assert_eq!(backend.borrow().acquires, 0);
    assert_eq!(manager.status().phase, Phase::AcquireFailed);
    assert!(!manager.is_held());
    assert!(manager.release(BINDING));
    assert_eq!(manager.status().phase, Phase::Idle);

    assert_eq!(manager.request(BINDING), Err(RequestError::AcquireFailed));
    backend.borrow_mut().fail = false;
    assert_eq!(manager.request(BINDING), Ok(()));
    assert_eq!(backend.borrow().acquires, 1);
    assert!(events
        .borrow()
        .iter()
        .any(|status| status.phase == Phase::AcquireFailed));
}

#[test]
fn teardown_and_drop_release_without_allowing_later_requests() {
    let backend = fake_backend();
    let (mut manager, _, _) = fake_manager(backend.clone(), true);
    assert!(manager.update(BINDING, Access::Allowed));
    assert_eq!(manager.request(BINDING), Ok(()));
    manager.end();
    manager.end();
    assert_eq!(drops(&backend), 1);
    assert_eq!(manager.status().availability, Availability::Disconnected);
    assert_eq!(manager.status().phase, Phase::Idle);
    assert_eq!(manager.request(BINDING), Err(RequestError::Ended));
    assert!(!manager.release(BINDING));
    assert!(!manager.update(BINDING, Access::Allowed));
    drop(manager);
    assert_eq!(drops(&backend), 1);

    let (mut dropped, _, _) = fake_manager(backend.clone(), true);
    assert!(dropped.update(BINDING, Access::Allowed));
    assert_eq!(dropped.request(BINDING), Ok(()));
    drop(dropped);
    assert_eq!(drops(&backend), 2);
}

#[test]
fn live_status_reports_power_facts_from_the_supplied_function() {
    let backend = fake_backend();
    let (mut manager, events, power) = fake_manager(backend, true);
    assert!(manager.update(BINDING, Access::Allowed));
    let before = events.borrow().len();
    *power.borrow_mut() = HostPowerStatus {
        on_ac: Some(true),
        prevent_sleep: false,
    };
    manager.refresh();
    let seen = events.borrow();
    assert_eq!(seen.len(), before + 1);
    assert_eq!(
        seen.last().unwrap().host_power,
        HostPowerStatus {
            on_ac: Some(true),
            prevent_sleep: false,
        }
    );
    assert_eq!(manager.status().host_power, seen.last().unwrap().host_power);
    manager.refresh();
    assert_eq!(events.borrow().len(), seen.len(), "unchanged status is quiet");
}
