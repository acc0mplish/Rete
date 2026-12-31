//! Native authorized desktop use of the saved credential-vault binding (#115).
//!
//! `test` and `initiate` run single-flight and cancellation-aware. Each one
//! checks the saved binding and policy, the fixed official CLI path, explicit
//! user confirmation through NSAlert, then rechecks binding, policy, CLI and
//! the cancellation epoch before and after the one-use vault fetch. A cancelled
//! or stale result is dropped, never released. Errors and audit tokens are
//! closed constants; provider or CLI output never reaches caller or audit.

#![forbid(unsafe_code)]

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rete_link::secure::{Initiator, InitiatorParams};
use rete_module::manifest::Role;
use tauri::AppHandle;

#[cfg(feature = "vault-bitwarden")]
use super::BitwardenBinding;
#[cfg(feature = "vault-one-password")]
use super::OnePasswordBinding;
use super::desktop_store::Binding;
use super::{Consumer, PairingError, Privileges, Vault, VaultError, VaultGate};

const PROVIDER_ONE_PASSWORD: &str = "onePassword";
const PROVIDER_BITWARDEN: &str = "bitwarden";
const TEST_CONSUMER: &str = "vault.test";
const UNKNOWN_PROVIDER: &str = "unknown";
#[cfg(feature = "vault-one-password")]
const OP_CLI: &str = "/usr/local/bin/op";
#[cfg(feature = "vault-bitwarden")]
const BW_CLI: &str = "/usr/local/bin/bw";

const ACTION_TEST: &str = "test";
const ACTION_PAIRING: &str = "pair";

const E_OK: &str = "ok";
const E_BUSY: &str = "busy";
const E_LOOKUP: &str = "lookup_failed";
const E_DENIED: &str = "provider_denied";
const E_CLI: &str = "cli_missing";
const E_DECLINED: &str = "declined";
const E_CANCELLED: &str = "cancelled";
const E_STALE: &str = "stale";
const E_UNSUPPORTED: &str = "provider_unsupported";
const E_BINDING: &str = "invalid_binding";
const E_CONSUMER: &str = "invalid_consumer";
const E_CREDENTIAL: &str = "invalid_credential";
const E_REFUSED: &str = "vault_refused";
const E_VAULT_DENIED: &str = "vault_denied";
const E_VAULT_CANCELLED: &str = "vault_cancelled";
const E_REQUEST: &str = "invalid_request";
const E_INITIATE: &str = "initiation_failed";

static FLIGHT: AtomicBool = AtomicBool::new(false);
static EPOCH: AtomicU64 = AtomicU64::new(0);

struct FlightGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> FlightGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self { flag })
    }
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

trait Ports {
    fn active(&self) -> bool {
        true
    }
    fn lookup(&self, server: &str, code: &str) -> Result<Binding, &'static str>;
    fn allowed(&self, provider: &str) -> bool;
    fn cli_exists(&self, provider: &str) -> bool;
    fn confirm(&self, server: &str, code: &str, provider: &str, action: &str) -> bool;
    fn audit(&self, provider: &str, action: &str, outcome: &str);
}

struct NativePorts<'a> {
    app: &'a AppHandle,
    start: u64,
    alive: Option<&'a AtomicBool>,
}

impl Ports for NativePorts<'_> {
    fn active(&self) -> bool {
        self.start == epoch() && self.alive.is_none_or(|a| a.load(Ordering::Acquire))
    }
    fn lookup(&self, server: &str, code: &str) -> Result<Binding, &'static str> {
        super::desktop_store::lookup(server, code)
    }
    fn allowed(&self, provider: &str) -> bool {
        super::desktop_policy::allowed(provider)
    }
    fn cli_exists(&self, provider: &str) -> bool {
        cli_present(provider)
    }
    fn confirm(&self, server: &str, code: &str, provider: &str, action: &str) -> bool {
        super::desktop::confirm(self.app, server, code, provider, action)
    }
    fn audit(&self, provider: &str, action: &str, outcome: &str) {
        super::desktop_policy::audit(provider, action, outcome);
    }
}

fn cli_path(provider: &str) -> Option<&'static str> {
    match provider {
        #[cfg(feature = "vault-one-password")]
        PROVIDER_ONE_PASSWORD => Some(OP_CLI),
        #[cfg(feature = "vault-bitwarden")]
        PROVIDER_BITWARDEN => Some(BW_CLI),
        _ => None,
    }
}

fn cli_present(provider: &str) -> bool {
    cli_path(provider).is_some_and(|path| Path::new(path).is_file())
}

fn closed_provider(provider: &str) -> &'static str {
    match provider {
        PROVIDER_ONE_PASSWORD => PROVIDER_ONE_PASSWORD,
        PROVIDER_BITWARDEN => PROVIDER_BITWARDEN,
        _ => UNKNOWN_PROVIDER,
    }
}

fn current(epoch: &AtomicU64, start: u64) -> bool {
    epoch.load(Ordering::Acquire) == start
}

fn stop<T>(
    ports: &dyn Ports,
    provider: &str,
    action: &str,
    token: &'static str,
) -> Result<T, &'static str> {
    ports.audit(provider, action, token);
    Err(token)
}

fn recheck(ports: &dyn Ports, expected: &Binding, server: &str, code: &str) -> bool {
    matches!(ports.lookup(server, code), Ok(current) if &current == expected)
        && ports.allowed(&expected.provider)
        && ports.cli_exists(&expected.provider)
}

fn is_six_digits(bytes: &[u8]) -> bool {
    bytes.len() == 6 && bytes.iter().all(u8::is_ascii_digit)
}

fn map_vault(error: VaultError) -> &'static str {
    match error {
        VaultError::ProviderDenied(_) => E_VAULT_DENIED,
        VaultError::ProviderCancelled(_) => E_VAULT_CANCELLED,
        _ => E_REFUSED,
    }
}

fn map_pairing(error: PairingError) -> &'static str {
    match error {
        PairingError::Vault(error) => map_vault(error),
        PairingError::InvalidRequest => E_REQUEST,
        PairingError::InvalidPairing => E_CREDENTIAL,
        PairingError::InitiationFailed => E_INITIATE,
    }
}

fn public_error(token: &'static str) -> &'static str {
    match token {
        E_OK => "ok",
        E_BUSY => "busy",
        E_CANCELLED | E_DECLINED | E_STALE | E_VAULT_CANCELLED => "cancelled",
        E_CLI => "not_installed",
        E_DENIED => "blocked",
        E_LOOKUP => "missing",
        E_BINDING | E_CREDENTIAL | E_REQUEST => "invalid",
        E_VAULT_DENIED => "denied",
        E_UNSUPPORTED | E_REFUSED => "unavailable",
        _ => "failed",
    }
}

fn run<R>(
    flight: &AtomicBool,
    epoch: &AtomicU64,
    ports: &dyn Ports,
    server: &str,
    code: &str,
    action: &'static str,
    operation: impl FnOnce(&Binding, VaultGate) -> Result<R, &'static str>,
) -> Result<R, &'static str> {
    let Some(_guard) = FlightGuard::acquire(flight) else {
        ports.audit(UNKNOWN_PROVIDER, action, E_BUSY);
        return Err(E_BUSY);
    };
    let start = epoch.load(Ordering::Acquire);
    if !ports.active() {
        return stop(ports, UNKNOWN_PROVIDER, action, E_CANCELLED);
    }
    let binding = match ports.lookup(server, code) {
        Ok(binding) => binding,
        Err(_) => return stop(ports, UNKNOWN_PROVIDER, action, E_LOOKUP),
    };
    let provider = binding.provider.clone();
    let audited = closed_provider(&provider);
    if !ports.allowed(&provider) {
        return stop(ports, audited, action, E_DENIED);
    }
    if !ports.cli_exists(&provider) {
        return stop(ports, audited, action, E_CLI);
    }
    if !current(epoch, start) || !ports.active() {
        return stop(ports, audited, action, E_CANCELLED);
    }
    if !ports.confirm(server, code, &provider, action) {
        if !current(epoch, start) || !ports.active() {
            return stop(ports, audited, action, E_CANCELLED);
        }
        return stop(ports, audited, action, E_DECLINED);
    }
    if !current(epoch, start) || !ports.active() {
        return stop(ports, audited, action, E_CANCELLED);
    }
    if !recheck(ports, &binding, server, code) {
        return stop(ports, audited, action, E_STALE);
    }
    if !current(epoch, start) || !ports.active() {
        return stop(ports, audited, action, E_CANCELLED);
    }
    let gate = VaultGate {
        runtime_enabled: true,
        role: Role::Controller,
        ..VaultGate::default()
    };
    let result = match operation(&binding, gate) {
        Ok(result) => result,
        Err(token) => return stop(ports, audited, action, token),
    };
    if !current(epoch, start) || !ports.active() {
        drop(result);
        return stop(ports, audited, action, E_CANCELLED);
    }
    if !recheck(ports, &binding, server, code) {
        drop(result);
        return stop(ports, audited, action, E_STALE);
    }
    if !current(epoch, start) || !ports.active() {
        drop(result);
        return stop(ports, audited, action, E_CANCELLED);
    }
    ports.audit(audited, action, E_OK);
    if !current(epoch, start) || !ports.active() {
        drop(result);
        ports.audit(audited, action, E_CANCELLED);
        return Err(E_CANCELLED);
    }
    Ok(result)
}

fn run_test_operation(binding: &Binding, gate: VaultGate) -> Result<(), &'static str> {
    #[cfg(feature = "vault-one-password")]
    if binding.provider == PROVIDER_ONE_PASSWORD {
        let vault_id = binding.vault_id.as_deref().ok_or(E_BINDING)?;
        let item = OnePasswordBinding::new(vault_id, &binding.item_id).map_err(|_| E_BINDING)?;
        let consumer = Consumer::new(TEST_CONSUMER).map_err(|_| E_CONSUMER)?;
        let mut vault = Vault::new(gate);
        item.install(&mut vault);
        vault.grant(&consumer, item.reference().clone(), Privileges::READ);
        return match item.use_once(&mut vault, &consumer, is_six_digits) {
            Ok(true) => Ok(()),
            Ok(false) => Err(E_CREDENTIAL),
            Err(error) => Err(map_vault(error)),
        };
    }
    #[cfg(feature = "vault-bitwarden")]
    if binding.provider == PROVIDER_BITWARDEN {
        let item = BitwardenBinding::new(&binding.item_id).map_err(|_| E_BINDING)?;
        let consumer = Consumer::new(TEST_CONSUMER).map_err(|_| E_CONSUMER)?;
        let mut vault = Vault::new(gate);
        item.install(&mut vault);
        vault.grant(&consumer, item.reference().clone(), Privileges::READ);
        return match item.use_once(&mut vault, &consumer, is_six_digits) {
            Ok(true) => Ok(()),
            Ok(false) => Err(E_CREDENTIAL),
            Err(error) => Err(map_vault(error)),
        };
    }
    Err(E_UNSUPPORTED)
}

fn run_initiate_operation(
    binding: &Binding,
    gate: VaultGate,
    params: InitiatorParams<'_>,
) -> Result<(Initiator, Vec<u8>), &'static str> {
    #[cfg(feature = "vault-one-password")]
    if binding.provider == PROVIDER_ONE_PASSWORD {
        let vault_id = binding.vault_id.as_deref().ok_or(E_BINDING)?;
        let item = OnePasswordBinding::new(vault_id, &binding.item_id).map_err(|_| E_BINDING)?;
        let consumer = OnePasswordBinding::pairing_consumer(params.code).map_err(|_| E_REQUEST)?;
        let mut vault = Vault::new(gate);
        item.install(&mut vault);
        vault.grant(&consumer, item.reference().clone(), Privileges::READ);
        return item
            .initiate_pairing(&mut vault, params)
            .map_err(map_pairing);
    }
    #[cfg(feature = "vault-bitwarden")]
    if binding.provider == PROVIDER_BITWARDEN {
        let item = BitwardenBinding::new(&binding.item_id).map_err(|_| E_BINDING)?;
        let consumer = BitwardenBinding::pairing_consumer(params.code).map_err(|_| E_REQUEST)?;
        let mut vault = Vault::new(gate);
        item.install(&mut vault);
        vault.grant(&consumer, item.reference().clone(), Privileges::READ);
        return item
            .initiate_pairing(&mut vault, params)
            .map_err(map_pairing);
    }
    Err(E_UNSUPPORTED)
}

/// Verifies the saved six-digit pairing credential for one explicit desktop user.
pub(crate) fn test(
    app: &AppHandle,
    server: &str,
    code: &str,
    start: u64,
) -> Result<(), &'static str> {
    let ports = NativePorts {
        app,
        start,
        alive: None,
    };
    run(
        &FLIGHT,
        &EPOCH,
        &ports,
        server,
        code,
        ACTION_TEST,
        run_test_operation,
    )
    .map_err(public_error)
}

/// Starts first pairing with the saved vault binding for one explicit desktop user.
pub(crate) fn initiate(
    app: &AppHandle,
    server: &str,
    params: InitiatorParams<'_>,
    start: u64,
    alive: &AtomicBool,
) -> Result<(Initiator, Vec<u8>), &'static str> {
    let ports = NativePorts {
        app,
        start,
        alive: Some(alive),
    };
    let code = params.code.to_string();
    run(
        &FLIGHT,
        &EPOCH,
        &ports,
        server,
        &code,
        ACTION_PAIRING,
        move |binding, gate| run_initiate_operation(binding, gate, params),
    )
    .map_err(public_error)
}

/// Current cancellation epoch for outstanding `test` or `initiate` calls.
pub(crate) fn epoch() -> u64 {
    EPOCH.load(Ordering::Acquire)
}

/// Invalidates every outstanding `test` or `initiate` call.
pub(crate) fn cancel() {
    EPOCH.fetch_add(1, Ordering::AcqRel);
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod vault_tests;
