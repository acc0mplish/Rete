//! Local opt-in Bitwarden desktop diagnostic for #115.
//!
//! Available only on macOS non-agent full/controller builds with
//! `vault-bitwarden`. It requires an interactive terminal, fresh explicit user
//! consent each run and no command-line arguments. It reads only a local test
//! item identifier (a canonical UUID) from stdin, accepts only a six ASCII
//! digit Rete pairing code, and prints only fixed public status values. It
//! never requests a password or token and never prints identifiers.

use std::process::ExitCode;

#[cfg(all(
    target_os = "macos",
    feature = "vault-bitwarden",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
mod supported {
    use std::io::{self, BufRead, IsTerminal};
    use std::process::ExitCode;

    use rete_lib::credential_vault::{BitwardenBinding, Consumer, Privileges, Vault, VaultGate};

    const CONSUMER_ID: &str = "rete.bitwarden-check";
    const RETE_PAIRING_DIGITS: usize = 6;

    fn read_trimmed(input: &mut impl BufRead) -> Option<String> {
        let mut line = String::new();
        match input.read_line(&mut line) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(line.trim().to_owned()),
        }
    }

    // Rete pairing validation accepts exactly six ASCII digits.
    fn is_rete_pairing_code(bytes: &[u8]) -> bool {
        bytes.len() == RETE_PAIRING_DIGITS && bytes.iter().all(|byte| byte.is_ascii_digit())
    }

    pub fn run() -> ExitCode {
        if std::env::args_os().nth(1).is_some() {
            println!("status: arguments_unsupported");
            return ExitCode::FAILURE;
        }
        if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
            println!("status: terminal_required");
            return ExitCode::FAILURE;
        }

        println!("Local Bitwarden desktop diagnostic for an authorized user.");
        println!("Uses only a local test item; no password or token is requested.");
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

        println!("Test item ID (canonical UUID):");
        let Some(item_id) = read_trimmed(&mut input) else {
            println!("status: item_id_unavailable");
            return ExitCode::FAILURE;
        };

        let binding = match BitwardenBinding::new(&item_id) {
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

        match binding.use_once(&mut vault, &consumer, is_rete_pairing_code) {
            Ok(true) => {
                println!("status: ok");
                ExitCode::SUCCESS
            }
            Ok(false) => {
                println!("status: pairing_code_rejected");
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
    feature = "vault-bitwarden",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
fn main() -> ExitCode {
    supported::run()
}

#[cfg(not(all(
    target_os = "macos",
    feature = "vault-bitwarden",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
)))]
fn main() -> ExitCode {
    println!("status: unsupported");
    ExitCode::FAILURE
}
