use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rete_module::manifest::Role;

use super::*;

struct FakePorts {
    binding: Binding,
    active: bool,
    allowed: bool,
    cli: bool,
    confirm: bool,
    lookups: RefCell<VecDeque<Result<Binding, &'static str>>>,
    calls: RefCell<Vec<&'static str>>,
    audits: RefCell<Vec<(String, String, String)>>,
    on_confirm: Option<Box<dyn Fn()>>,
}

impl FakePorts {
    fn new(binding: Binding) -> Self {
        Self {
            binding,
            active: true,
            allowed: true,
            cli: true,
            confirm: true,
            lookups: RefCell::new(VecDeque::new()),
            calls: RefCell::new(Vec::new()),
            audits: RefCell::new(Vec::new()),
            on_confirm: None,
        }
    }
    fn calls(&self) -> Vec<&'static str> {
        self.calls.borrow().clone()
    }
    fn outcomes(&self) -> Vec<String> {
        self.audits
            .borrow()
            .iter()
            .map(|audit| audit.2.clone())
            .collect()
    }
}

impl Ports for FakePorts {
    fn active(&self) -> bool {
        self.active
    }
    fn lookup(&self, _server: &str, _code: &str) -> Result<Binding, &'static str> {
        self.calls.borrow_mut().push("lookup");
        match self.lookups.borrow_mut().pop_front() {
            Some(next) => next,
            None => Ok(self.binding.clone()),
        }
    }
    fn allowed(&self, _provider: &str) -> bool {
        self.calls.borrow_mut().push("allowed");
        self.allowed
    }
    fn cli_exists(&self, _provider: &str) -> bool {
        self.calls.borrow_mut().push("cli");
        self.cli
    }
    fn confirm(&self, _server: &str, _code: &str, _provider: &str, _action: &str) -> bool {
        self.calls.borrow_mut().push("confirm");
        if let Some(hook) = &self.on_confirm {
            hook();
        }
        self.confirm
    }
    fn audit(&self, provider: &str, action: &str, outcome: &str) {
        self.audits
            .borrow_mut()
            .push((provider.to_owned(), action.to_owned(), outcome.to_owned()));
    }
}

fn binding() -> Binding {
    Binding {
        provider: PROVIDER_ONE_PASSWORD.to_owned(),
        vault_id: Some("a".repeat(26)),
        item_id: "b".repeat(26),
    }
}

fn other() -> Binding {
    Binding {
        item_id: "c".repeat(26),
        ..binding()
    }
}

struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

#[test]
fn flight_guard_is_raii_single_flight() {
    let flag = AtomicBool::new(false);
    let guard = FlightGuard::acquire(&flag).expect("first acquires");
    assert!(FlightGuard::acquire(&flag).is_none());
    drop(guard);
    assert!(FlightGuard::acquire(&flag).is_some());
}

#[test]
fn busy_call_is_refused_without_lookup_and_audited() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let held = FlightGuard::acquire(&FLIGHT).expect("held flight");
    let ports = FakePorts::new(binding());
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| Ok(()),
    );
    assert_eq!(result, Err(E_BUSY));
    assert!(ports.calls().is_empty());
    assert_eq!(ports.outcomes(), vec![E_BUSY]);
    drop(held);
}

#[test]
fn run_checks_policy_cli_confirm_and_rechecks_both_sides() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let expected = binding();
    let ports = FakePorts::new(expected.clone());
    let result: Result<u32, &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |got, gate| {
            assert!(got == &expected);
            assert_eq!(gate.role, Role::Controller);
            assert!(gate.runtime_enabled);
            Ok(9)
        },
    );
    assert_eq!(result, Ok(9));
    assert_eq!(
        ports.calls(),
        [
            "lookup", "allowed", "cli", "confirm", "lookup", "allowed", "cli", "lookup", "allowed",
            "cli"
        ]
    );
    let audits = ports.audits.borrow();
    assert_eq!(audits.len(), 1);
    assert_eq!(
        audits[0],
        (
            PROVIDER_ONE_PASSWORD.to_owned(),
            ACTION_TEST.to_owned(),
            E_OK.to_owned()
        )
    );
}

#[test]
fn lookup_failure_maps_to_closed_error_without_store_detail() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let ports = FakePorts::new(binding());
    ports
        .lookups
        .borrow_mut()
        .push_back(Err("synthetic-store-detail"));
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| Ok(()),
    );
    assert_eq!(result, Err(E_LOOKUP));
    assert!(!result.unwrap_err().contains("synthetic-store-detail"));
    assert_eq!(ports.outcomes(), vec![E_LOOKUP]);
}

#[test]
fn disallowed_provider_stops_before_cli_and_confirm() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let mut ports = FakePorts::new(binding());
    ports.allowed = false;
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_DENIED));
    assert_eq!(ports.calls(), ["lookup", "allowed"]);
    assert!(!called.get());
    assert_eq!(ports.outcomes(), vec![E_DENIED]);
}

#[test]
fn missing_cli_stops_before_confirm() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let mut ports = FakePorts::new(binding());
    ports.cli = false;
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_CLI));
    assert_eq!(ports.calls(), ["lookup", "allowed", "cli"]);
    assert!(!called.get());
    assert_eq!(ports.outcomes(), vec![E_CLI]);
}

#[test]
fn declined_confirmation_never_runs_operation() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let mut ports = FakePorts::new(binding());
    ports.confirm = false;
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_DECLINED));
    assert_eq!(ports.calls(), ["lookup", "allowed", "cli", "confirm"]);
    assert!(!called.get());
    assert_eq!(ports.outcomes(), vec![E_DECLINED]);
}

#[test]
fn changed_lookup_before_operation_is_stale() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let ports = FakePorts::new(binding());
    ports.lookups.borrow_mut().push_back(Ok(other()));
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_STALE));
    assert_eq!(
        ports.calls(),
        ["lookup", "allowed", "cli", "confirm", "lookup"]
    );
    assert!(!called.get());
    assert_eq!(ports.outcomes(), vec![E_STALE]);
}

#[test]
fn changed_lookup_after_operation_drops_result() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let flag = Arc::new(AtomicBool::new(false));
    let ports = FakePorts::new(binding());
    for next in [Ok(binding()), Ok(binding()), Ok(other())] {
        ports.lookups.borrow_mut().push_back(next);
    }
    let result: Result<DropFlag, &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| Ok(DropFlag(flag.clone())),
    );
    assert_eq!(result.err(), Some(E_STALE));
    assert!(flag.load(Ordering::Acquire));
    assert_eq!(ports.outcomes(), vec![E_STALE]);
}

#[test]
fn operation_failure_is_audited_with_closed_token() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let ports = FakePorts::new(binding());
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| Err(E_REFUSED),
    );
    assert_eq!(result, Err(E_REFUSED));
    assert_eq!(ports.outcomes(), vec![E_REFUSED]);
}

#[test]
fn cancel_during_operation_drops_result_and_audits_cancelled() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let flag = Arc::new(AtomicBool::new(false));
    let ports = FakePorts::new(binding());
    let result: Result<DropFlag, &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            EPOCH.fetch_add(1, Ordering::AcqRel);
            Ok(DropFlag(flag.clone()))
        },
    );
    assert_eq!(result.err(), Some(E_CANCELLED));
    assert!(flag.load(Ordering::Acquire));
    assert_eq!(ports.outcomes(), vec![E_CANCELLED]);
    assert_eq!(ports.calls().len(), 7);
}

#[test]
fn cancel_during_confirm_stops_before_operation() {
    static FLIGHT: AtomicBool = AtomicBool::new(false);
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    let mut ports = FakePorts::new(binding());
    ports.on_confirm = Some(Box::new(|| {
        EPOCH.fetch_add(1, Ordering::AcqRel);
    }));
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &FLIGHT,
        &EPOCH,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_CANCELLED));
    assert_eq!(ports.calls(), ["lookup", "allowed", "cli", "confirm"]);
    assert!(!called.get());
    assert_eq!(ports.outcomes(), vec![E_CANCELLED]);
}

#[test]
fn inactive_queued_request_never_looks_up_or_prompts() {
    let flight = AtomicBool::new(false);
    let epoch = AtomicU64::new(0);
    let mut ports = FakePorts::new(binding());
    ports.active = false;
    let called = Cell::new(false);
    let result: Result<(), &'static str> = run(
        &flight,
        &epoch,
        &ports,
        "srv",
        "123456",
        ACTION_TEST,
        |_, _| {
            called.set(true);
            Ok(())
        },
    );
    assert_eq!(result, Err(E_CANCELLED));
    assert!(!called.get());
    assert!(ports.calls().is_empty());
    assert_eq!(ports.outcomes(), vec![E_CANCELLED]);
}

#[test]
fn six_digit_check_is_exact_ascii() {
    assert!(is_six_digits(b"000000"));
    assert!(is_six_digits(b"123456"));
    assert!(!is_six_digits(b""));
    assert!(!is_six_digits(b"12345"));
    assert!(!is_six_digits(b"1234567"));
    assert!(!is_six_digits(b"12345a"));
    assert!(!is_six_digits(b" 12345"));
    assert!(!is_six_digits("12345\u{ff16}".as_bytes()));
}

#[test]
fn cli_paths_are_the_fixed_official_locations() {
    #[cfg(feature = "vault-one-password")]
    assert_eq!(cli_path(PROVIDER_ONE_PASSWORD), Some("/usr/local/bin/op"));
    #[cfg(feature = "vault-bitwarden")]
    assert_eq!(cli_path(PROVIDER_BITWARDEN), Some("/usr/local/bin/bw"));
    assert_eq!(cli_path("other"), None);
}
