//! Read-only organization trust from an operator-mounted public file.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::VerifyingKey;
use rete_approval::{AdminCertificate, ApprovalError, Ed25519Crypto};
use rete_module::identity::{
    AdminApprovalChannel, OrgId, OrgPin, PublicKey, pin_org_key_from_admin_channel,
};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

const MAX_CONFIG_BYTES: usize = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    org_id: String,
    public_key: String,
    #[serde(default, deserialize_with = "present_string")]
    admin_certificate: Option<String>,
}

fn present_string<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

struct MountedAdminKey(OrgId, PublicKey);

impl AdminApprovalChannel for MountedAdminKey {
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
        Some((self.0, self.1))
    }
}

pub struct OrganizationTrust {
    pin: OrgPin,
    certificate: Option<AdminCertificate>,
}

impl OrganizationTrust {
    pub fn load(path: &Path) -> Result<Self> {
        Self::read_config(path).ok_or_else(|| anyhow!("invalid RETE_WEB_ORG_TRUST"))
    }

    fn read_config(path: &Path) -> Option<Self> {
        if !fs::metadata(path).ok()?.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        file.take((MAX_CONFIG_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()?;
        Self::parse(&bytes)
    }

    fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.len() > MAX_CONFIG_BYTES
            || bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{')
        {
            return None;
        }
        let config: Config = serde_json::from_slice(bytes).ok()?;
        let org_id = OrgId::from_bytes(STANDARD.decode(config.org_id).ok()?.try_into().ok()?);
        let public_key =
            PublicKey::from_bytes(STANDARD.decode(config.public_key).ok()?.try_into().ok()?);
        ensure_valid_key(&public_key)?;
        let pin =
            pin_org_key_from_admin_channel(&Ed25519Crypto, &MountedAdminKey(org_id, public_key))
                .ok()?;
        let certificate = if let Some(encoded) = config.admin_certificate {
            let certificate = AdminCertificate::from_cbor(&STANDARD.decode(encoded).ok()?).ok()?;
            ensure_valid_key(certificate.admin_public_key())?;
            Some(certificate)
        } else {
            None
        };
        Some(Self { pin, certificate })
    }

    fn certificate_status(&self, now: Option<u64>) -> &'static str {
        let Some(certificate) = &self.certificate else {
            return "not_configured";
        };
        let Some(now) = now else {
            return "invalid";
        };
        match certificate.verify(&Ed25519Crypto, &self.pin, now, *self.pin.org_id()) {
            Ok(_) => "verified",
            Err(ApprovalError::CertificateExpired { .. }) => "expired",
            Err(_) => "invalid",
        }
    }
}

fn ensure_valid_key(public_key: &PublicKey) -> Option<()> {
    let bytes = public_key.as_bytes();
    let key = VerifyingKey::from_bytes(bytes).ok()?;
    // Dalek accepts ZIP-215 encodings. Require canonical encoding and reject small-order keys.
    (!key.is_weak() && key.to_edwards().compress().as_bytes() == bytes).then_some(())
}

pub fn trust_status(trust: Option<&OrganizationTrust>) -> Value {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs());
    trust_status_at(trust, now)
}

fn trust_status_at(trust: Option<&OrganizationTrust>, now: Option<u64>) -> Value {
    let pin = if trust.is_some() {
        "configured"
    } else {
        "not_configured"
    };
    let certificate = trust.map_or("not_configured", |trust| trust.certificate_status(now));
    let verified = certificate == "verified";
    json!({
        "pin": { "status": pin, "verified": false },
        "certificate": { "status": certificate, "verified": verified },
        "registration_allowed": false,
        "block_reason": if verified {
            "registration_unavailable"
        } else {
            "verified_organization_trust_required"
        },
        "auto_registration_allowed": false,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use rete_approval::Ed25519Signer;
    use rete_module::identity::{Signature, derive_key_id};

    const ORG: OrgId = OrgId::from_bytes([17; 16]);

    fn org_signer() -> Ed25519Signer {
        Ed25519Signer::from_seed([21; 32])
    }

    fn signed_certificate(signer: &Ed25519Signer, org: OrgId, expires_at: u64) -> AdminCertificate {
        let admin = Ed25519Signer::from_seed([31; 32]).public_key();
        let key_id = derive_key_id(&Ed25519Crypto, &admin);
        let unsigned = AdminCertificate::new(
            org,
            key_id,
            admin,
            expires_at,
            Signature::from_bytes([0; 64]),
        );
        let signature = signer.sign_message(&unsigned.signing_input().unwrap());
        AdminCertificate::new(org, key_id, admin, expires_at, signature)
    }

    fn config(certificate: Option<&AdminCertificate>) -> Value {
        let mut config = json!({
            "org_id": STANDARD.encode(ORG.as_bytes()),
            "public_key": STANDARD.encode(org_signer().public_key().as_bytes()),
        });
        if let Some(certificate) = certificate {
            config["admin_certificate"] = json!(STANDARD.encode(certificate.to_cbor().unwrap()));
        }
        config
    }

    fn parse_config(config: Value) -> Option<OrganizationTrust> {
        OrganizationTrust::parse(&serde_json::to_vec(&config).unwrap())
    }

    pub(crate) fn signed_trust(expires_at: u64) -> OrganizationTrust {
        let certificate = signed_certificate(&org_signer(), ORG, expires_at);
        parse_config(config(Some(&certificate))).unwrap()
    }

    fn assert_report(trust: Option<&OrganizationTrust>, now: Option<u64>, expected: &str) {
        let verified = expected == "verified";
        assert_eq!(
            trust_status_at(trust, now),
            json!({
                "pin": {
                    "status": if trust.is_some() { "configured" } else { "not_configured" },
                    "verified": false,
                },
                "certificate": { "status": expected, "verified": verified },
                "registration_allowed": false,
                "auto_registration_allowed": false,
                "block_reason": if verified {
                    "registration_unavailable"
                } else {
                    "verified_organization_trust_required"
                },
            })
        );
    }

    #[test]
    fn absent_and_pin_only_configurations() {
        assert_report(None, None, "not_configured");
        let trust = parse_config(config(None)).unwrap();
        assert_report(Some(&trust), None, "not_configured");
    }

    #[test]
    fn signed_certificate_is_rechecked_at_expiry_and_fails_closed_without_time() {
        let trust = signed_trust(100);
        assert_report(Some(&trust), Some(99), "verified");
        assert_report(Some(&trust), Some(100), "expired");
        assert_report(Some(&trust), Some(101), "expired");
        assert_report(Some(&trust), None, "invalid");
    }

    #[test]
    fn wrong_issuer_wrong_org_and_tampering_are_invalid_even_after_expiry() {
        let wrong_issuer = signed_certificate(&Ed25519Signer::from_seed([41; 32]), ORG, 100);
        let wrong_org = signed_certificate(&org_signer(), OrgId::from_bytes([18; 16]), 100);
        let valid = signed_certificate(&org_signer(), ORG, 100);
        let tampered = AdminCertificate::new(
            *valid.org_id(),
            *valid.approver_key_id(),
            *valid.admin_public_key(),
            101,
            *valid.signature(),
        );
        for certificate in [wrong_issuer, wrong_org, tampered] {
            let trust = parse_config(config(Some(&certificate))).unwrap();
            assert_report(Some(&trust), Some(99), "invalid");
            assert_report(Some(&trust), Some(102), "invalid");
        }
    }

    #[test]
    fn rejects_unknown_duplicate_missing_and_non_object_fields() {
        let valid = config(None);
        for input in [
            json!([valid["org_id"], valid["public_key"]]).to_string(),
            json!({ "org_id": valid["org_id"] }).to_string(),
            json!({ "public_key": valid["public_key"] }).to_string(),
            format!(
                r#"{{"org_id":{},"public_key":{},"org_id":{}}}"#,
                valid["org_id"], valid["public_key"], valid["org_id"]
            ),
            format!("{}null", valid),
        ] {
            assert!(OrganizationTrust::parse(input.as_bytes()).is_none());
        }
        let mut unknown = valid.clone();
        unknown["extra"] = json!(true);
        assert!(parse_config(unknown).is_none());
        let mut null = valid;
        null["admin_certificate"] = Value::Null;
        assert!(parse_config(null).is_none());
    }

    #[test]
    fn rejects_bad_base64_lengths_keys_and_cbor() {
        let canonical_org = STANDARD.encode(ORG.as_bytes());
        for invalid_org in [
            canonical_org.trim_end_matches('=').to_owned(),
            STANDARD.encode([0; 15]),
            format!(" {canonical_org}"),
            STANDARD.encode([255; 16]).replace('/', "_"),
        ] {
            let mut invalid = config(None);
            invalid["org_id"] = json!(invalid_org);
            assert!(parse_config(invalid).is_none());
        }

        // Small-order and noncanonical Edwards encodings, and a truncated key.
        for key in [vec![0; 32], vec![255; 32], vec![0; 31]] {
            let mut invalid = config(None);
            invalid["public_key"] = json!(STANDARD.encode(key));
            assert!(parse_config(invalid).is_none());
        }

        let certificate = signed_certificate(&org_signer(), ORG, 100);
        let bytes = certificate.to_cbor().unwrap();
        let mut noncanonical = vec![0x98, 5]; // Nonminimal array length.
        noncanonical.extend_from_slice(&bytes[1..]);
        let mut trailing = bytes.clone();
        trailing.push(0);
        for cbor in [vec![0], noncanonical, trailing] {
            let mut invalid = config(None);
            invalid["admin_certificate"] = json!(STANDARD.encode(cbor));
            assert!(parse_config(invalid).is_none());
        }

        let weak_admin = PublicKey::from_bytes([0; 32]);
        let weak_certificate = AdminCertificate::new(
            ORG,
            derive_key_id(&Ed25519Crypto, &weak_admin),
            weak_admin,
            100,
            *certificate.signature(),
        );
        assert!(parse_config(config(Some(&weak_certificate))).is_none());
    }

    #[test]
    fn enforces_config_byte_limit_and_redacts_load_errors() {
        let mut input = serde_json::to_vec(&config(None)).unwrap();
        input.resize(MAX_CONFIG_BYTES, b' ');
        assert!(OrganizationTrust::parse(&input).is_some());
        input.push(b' ');
        assert!(OrganizationTrust::parse(&input).is_none());

        let error = OrganizationTrust::load(Path::new(".")).err().unwrap();
        assert_eq!(format!("{error:#}"), "invalid RETE_WEB_ORG_TRUST");
    }
}
