//! Local opt-in 1Password desktop diagnostic for #115.
//!
//! Available only on macOS non-agent full/controller builds with
//! `vault-one-password`. It requires an interactive terminal and fresh user
//! consent each run, reads only test vault and item identifiers from stdin,
//! and prints only fixed public status values. It never requests a password.

use std::process::ExitCode;

#[cfg(all(
    target_os = "macos",
    feature = "vault-one-password",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
mod supported {
    use std::io::{self, BufRead, IsTerminal};
    use std::process::ExitCode;

    use rete_lib::credential_vault::{Consumer, OnePasswordBinding, Privileges, Vault, VaultGate};

    const CONSUMER_ID: &str = "rete.one-password-check";

    fn read_trimmed(input: &mut impl BufRead) -> Option<String> {
        let mut line = String::new();
        match input.read_line(&mut line) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(line.trim().to_owned()),
        }
    }

    pub fn run() -> ExitCode {
        if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
            println!("status: terminal_required");
            return ExitCode::FAILURE;
        }

        println!("Local 1Password desktop diagnostic for an authorized user.");
        println!("Uses only a local test vault and item; no password is requested.");
        println!(
            "No organization access, remote action, file output, or credential display occurs."
        );
        println!("Type yes to continue:");

        let mut input = io::stdin().lock();
        let Some(consent) = read_trimmed(&mut input) else {
            println!("status: consent_unavailable");
            return ExitCode::FAILURE;
        };
        if !consent.eq_ignore_ascii_case("yes") {
            println!("status: consent_declined");
            return ExitCode::FAILURE;
        }

        println!("Test vault ID:");
        let Some(vault_id) = read_trimmed(&mut input) else {
            println!("status: vault_id_unavailable");
            return ExitCode::FAILURE;
        };
        println!("Test item ID:");
        let Some(item_id) = read_trimmed(&mut input) else {
            println!("status: item_id_unavailable");
            return ExitCode::FAILURE;
        };

        let binding = match OnePasswordBinding::new(&vault_id, &item_id) {
            Ok(binding) => binding,
            Err(_) => {
                println!("status: reference_rejected");
                return ExitCode::FAILURE;
            }
        };
        let consumer = match Consumer::new(CONSUMER_ID) {
            Ok(consumer) => consumer,
            Err(_) => {
                println!("status: consumer_rejected");
                return ExitCode::FAILURE;
            }
        };

        let mut vault = Vault::new(VaultGate {
            runtime_enabled: true,
            ..Default::default()
        });
        let _ = binding.install(&mut vault);
        vault.grant(&consumer, binding.reference().clone(), Privileges::READ);

        match binding.use_once(&mut vault, &consumer, |v| !v.is_empty()) {
            Ok(true) => {
                println!("status: ok");
                ExitCode::SUCCESS
            }
            Ok(false) => {
                println!("status: credential_empty");
                ExitCode::FAILURE
            }
            Err(error) => {
                println!("status: vault_refused");
                println!("reason: {}", error.code());
                ExitCode::FAILURE
            }
        }
    }
}

#[cfg(all(
    target_os = "macos",
    feature = "vault-one-password",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
fn main() -> ExitCode {
    supported::run()
}

#[cfg(not(all(
    target_os = "macos",
    feature = "vault-one-password",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
)))]
fn main() -> ExitCode {
    println!("status: unsupported");
    ExitCode::FAILURE
}
