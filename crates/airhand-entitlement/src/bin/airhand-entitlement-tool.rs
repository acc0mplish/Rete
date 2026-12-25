//! Local fixture tool for `ui.branding` product tokens.
//!
//! Subcommands:
//!
//! * `key-id --seed <64-hex>`: prints the Ed25519 public key and issuer key ID.
//! * `sign --seed <64-hex> --target org|device --target-id <32-hex>
//!   --issued <unix-sec> --expires <unix-sec> --out <path> [--grant ui.branding]`:
//!   signs a `ui.branding` token and writes the canonical CBOR token file.
//! * `verify --token <path> --now <unix-sec> --issuer <key-id-hex>:<pubkey-hex>
//!   [--org-id <32-hex>] [--device-id <32-hex>]`: verifies a token file
//!   offline. `--issuer` may be repeated.
//!
//! This tool is a local issuance/fixture helper, not a hosted issuance
//! service. See `docs/prd/M4-entitlement-design.md` for the token format and
//! remaining open decisions.

use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use airhand_entitlement::hex;
use airhand_entitlement::signer::TokenSigner;
use airhand_entitlement::token_file::verify_token_file;
use airhand_module::entitlement::{
    EntitlementVerdict, EntitlementVerifyContext, TokenTarget, TrustedIssuer,
};
use airhand_module::identity::{DeviceId, KeyId, OrgId, PublicKey};

const USAGE: &str = "\
usage:
  airhand-entitlement-tool key-id --seed <64-hex>
  airhand-entitlement-tool sign --seed <64-hex> --target org|device \\
      --target-id <32-hex> --issued <unix-sec> --expires <unix-sec> --out <path> \\
      [--grant ui.branding]
  airhand-entitlement-tool verify --token <path> --now <unix-sec> \\
      [--org-id <32-hex>] [--device-id <32-hex>] \\
      --issuer <key-id-hex>:<pubkey-hex> [--issuer ...]";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            eprintln!("{USAGE}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(command) = args.first().map(String::as_str) else {
        return Err("missing subcommand".to_owned());
    };
    if matches!(command, "help" | "--help" | "-h") {
        println!("{USAGE}");
        return Ok(());
    }
    let flags = parse_flags(&args[1..])?;
    match command {
        "key-id" => {
            flags.reject_unknown(&["seed"])?;
            command_key_id(&flags)
        }
        "sign" => {
            flags.reject_unknown(&[
                "seed",
                "target",
                "target-id",
                "issued",
                "expires",
                "out",
                "grant",
            ])?;
            command_sign(&flags)
        }
        "verify" => {
            flags.reject_unknown(&["token", "now", "org-id", "device-id", "issuer"])?;
            command_verify(&flags)
        }
        other => Err(format!("unknown subcommand {other}")),
    }
}

fn command_key_id(flags: &Flags) -> Result<(), String> {
    let signer = signer_from_flags(flags)?;
    println!("public_key {}", hex::encode(signer.public_key().as_bytes()));
    println!("key_id {}", hex::encode(signer.key_id().as_bytes()));
    Ok(())
}

fn command_sign(flags: &Flags) -> Result<(), String> {
    let signer = signer_from_flags(flags)?;
    if let Some(grant) = flags.single("grant")?
        && grant != "ui.branding"
    {
        return Err(format!(
            "unsupported grant {grant}; only ui.branding exists"
        ));
    }
    let target_id = hex::decode_fixed::<16>(&flags.required("target-id")?)
        .ok_or_else(|| "target-id must be 32 hex characters".to_owned())?;
    let target = match flags.required("target")?.as_str() {
        "org" => TokenTarget::Org(OrgId::from_bytes(target_id)),
        "device" => TokenTarget::Device(DeviceId::from_bytes(target_id)),
        other => return Err(format!("target must be org or device, got {other}")),
    };
    let issued = parse_u64(&flags.required("issued")?, "issued")?;
    let expires = parse_u64(&flags.required("expires")?, "expires")?;
    let out = PathBuf::from(flags.required("out")?);
    let token = signer
        .issue_ui_branding(target, issued, expires)
        .map_err(|error| error.to_string())?;
    std::fs::write(&out, token.to_cbor())
        .map_err(|error| format!("failed to write {}: {error}", out.display()))?;
    println!("issuer {}", hex::encode(signer.key_id().as_bytes()));
    println!("token {}", out.display());
    Ok(())
}

fn command_verify(flags: &Flags) -> Result<(), String> {
    let token_path = PathBuf::from(flags.required("token")?);
    let now = parse_u64(&flags.required("now")?, "now")?;
    let org_id = match flags.single("org-id")? {
        Some(value) => Some(OrgId::from_bytes(
            hex::decode_fixed::<16>(&value)
                .ok_or_else(|| "org-id must be 32 hex characters".to_owned())?,
        )),
        None => None,
    };
    let device_id = match flags.single("device-id")? {
        Some(value) => Some(DeviceId::from_bytes(
            hex::decode_fixed::<16>(&value)
                .ok_or_else(|| "device-id must be 32 hex characters".to_owned())?,
        )),
        None => None,
    };
    let issuer_values = flags.all("issuer");
    if issuer_values.is_empty() {
        return Err("verify requires at least one --issuer <key-id>:<public-key>".to_owned());
    }
    let mut issuers = Vec::with_capacity(issuer_values.len());
    for value in issuer_values {
        let (key_id_hex, public_key_hex) = value
            .split_once(':')
            .ok_or_else(|| format!("issuer must be key-id:public-key, got {value}"))?;
        let key_id = KeyId::from_bytes(
            hex::decode_fixed::<16>(key_id_hex)
                .ok_or_else(|| "issuer key id must be 32 hex characters".to_owned())?,
        );
        let public_key = PublicKey::from_bytes(
            hex::decode_fixed::<32>(public_key_hex)
                .ok_or_else(|| "issuer public key must be 64 hex characters".to_owned())?,
        );
        issuers.push(TrustedIssuer::from_parts(key_id, public_key));
    }
    let context = EntitlementVerifyContext::new(now, org_id, device_id);
    let verdict =
        verify_token_file(&token_path, &context, &issuers).map_err(|error| error.to_string())?;
    match verdict {
        EntitlementVerdict::Valid(token) => {
            println!("entitlement: valid");
            println!("expires: {}", token.expires);
        }
        EntitlementVerdict::Expired(token) => {
            println!("entitlement: expired");
            println!("expires: {}", token.expires);
        }
        EntitlementVerdict::Absent(reason) => {
            println!("entitlement: absent");
            println!("reason: {}", reason.as_str());
        }
    }
    Ok(())
}

fn signer_from_flags(flags: &Flags) -> Result<TokenSigner, String> {
    let seed = hex::decode_fixed::<32>(&flags.required("seed")?)
        .ok_or_else(|| "seed must be 64 hex characters".to_owned())?;
    Ok(TokenSigner::from_seed(seed))
}

fn parse_u64(value: &str, name: &str) -> Result<u64, String> {
    value
        .parse::<u64>()
        .map_err(|_| format!("{name} must be an unsigned integer"))
}

struct Flags {
    values: BTreeMap<String, Vec<String>>,
}

impl Flags {
    fn required(&self, name: &str) -> Result<String, String> {
        self.single(name)?
            .ok_or_else(|| format!("missing --{name}"))
    }

    fn single(&self, name: &str) -> Result<Option<String>, String> {
        let values = self.all(name);
        match values.len() {
            0 => Ok(None),
            1 => Ok(Some(values[0].clone())),
            _ => Err(format!("--{name} may be supplied only once")),
        }
    }

    fn all(&self, name: &str) -> &[String] {
        self.values.get(name).map(Vec::as_slice).unwrap_or(&[])
    }

    fn reject_unknown(&self, allowed: &[&str]) -> Result<(), String> {
        if let Some(unknown) = self
            .values
            .keys()
            .find(|name| !allowed.contains(&name.as_str()))
        {
            return Err(format!("unknown flag --{unknown}"));
        }
        Ok(())
    }
}

fn parse_flags(args: &[String]) -> Result<Flags, String> {
    let mut values: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut index = 0;
    while index < args.len() {
        let flag = &args[index];
        let Some(name) = flag.strip_prefix("--") else {
            return Err(format!("unexpected argument {flag}"));
        };
        if name.is_empty() {
            return Err("empty flag name".to_owned());
        }
        let value = args
            .get(index + 1)
            .ok_or_else(|| format!("missing value for --{name}"))?;
        if value.starts_with("--") {
            return Err(format!("missing value for --{name}"));
        }
        values
            .entry(name.to_owned())
            .or_default()
            .push(value.clone());
        index += 2;
    }
    Ok(Flags { values })
}
