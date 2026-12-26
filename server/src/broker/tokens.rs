//! 凭证：服务器签发的东西，以及怎么认它们。
//!
//! * 控制码的密钥（[`Broker::issue_secret`]）：被控端取回控制码要出示它。密钥由服务器签名，服务器重启之后、
//!   控制码空闲时也认得是不是本服务器为**这个控制码**签发的，所以注册不能用来探测控制码有没有人用；
//! * 重连凭证（[`Broker::resume_token`]）：控制端连上过这个控制码的证明，被控端换了密钥就作废。
//!
//! 比较一律用常数时间（[`ct_eq`]）：不能靠测量回答的快慢逐字节猜出来。

use rete_proto::signal::ResumeToken;
use sha2::{Digest, Sha256};

use super::Broker;
use crate::codes::Owner;

/// 被控端取回控制码用的密钥：现在的，以及换密钥之后被控端可能还没保存、所以暂时也认的旧密钥
#[derive(Clone, Copy)]
pub(super) struct Secrets {
    pub(super) cur: [u8; 16],
    pub(super) prev: Option<[u8; 16]>,
}

impl Secrets {
    pub(super) fn new(cur: [u8; 16]) -> Self {
        Self { cur, prev: None }
    }

    pub(super) fn owner(&self, secret: &[u8; 16]) -> Owner {
        if ct_eq(&self.cur, secret) {
            Owner::Current
        } else if self.prev.is_some_and(|p| ct_eq(&p, secret)) {
            Owner::Previous
        } else {
            Owner::Other
        }
    }
}

/// Primary resume-proof HMAC domain for newly issued tokens.
const RESUME_PROOF_DOMAIN: &[u8] = b"rete resume proof v1\0";
/// Legacy pre-rename resume-proof domain accepted for one major.
const LEGACY_RESUME_PROOF_DOMAIN: &[u8] = b"airhand resume proof v1\0";
/// Primary resume-token authentication domain for newly issued tokens.
const RESUME_TOKEN_DOMAIN: &[u8] = b"rete resume token v2\0";
/// Legacy pre-rename resume-token authentication domain accepted for one major.
const LEGACY_RESUME_TOKEN_DOMAIN: &[u8] = b"airhand resume token v2\0";
/// Primary control-code secret MAC domain for newly issued secrets.
const CODE_SECRET_DOMAIN: &[u8] = b"rete code secret v1\0";
/// Legacy pre-rename control-code secret MAC domain accepted for one major.
const LEGACY_CODE_SECRET_DOMAIN: &[u8] = b"airhand code secret v1\0";

/// 重连凭证的前一半：服务器为控制码 `code` 签的名（见 [`Broker::resume_token`]）
fn token_proof(key: &[u8; 32], code: u32) -> [u8; 8] {
    token_proof_with_domain(key, code, RESUME_PROOF_DOMAIN)
}

fn token_proof_with_domain(key: &[u8; 32], code: u32, domain: &[u8]) -> [u8; 8] {
    let mut parts: Vec<&[u8]> = Vec::with_capacity(2);
    parts.push(domain);
    let code_bytes = code.to_le_bytes();
    parts.push(&code_bytes);
    let mac = hmac_sha256(key, &parts);
    mac[..8].try_into().unwrap()
}

/// 重连凭证的后一半：只对密钥 `secret` 有效（见 [`Broker::resume_token`]）
fn token_auth(code: u32, secret: &[u8; 16]) -> [u8; 8] {
    token_auth_with_domain(code, secret, RESUME_TOKEN_DOMAIN)
}

fn token_auth_with_domain(code: u32, secret: &[u8; 16], domain: &[u8]) -> [u8; 8] {
    let mut h = Sha256::new();
    h.update(domain);
    h.update(code.to_le_bytes());
    h.update(secret);
    h.finalize()[..8].try_into().unwrap()
}

/// 比较凭证、密钥，用时与内容无关（不能靠测量回答的快慢逐字节猜出来）
pub(super) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// HMAC-SHA256（RFC 2104）。密钥 32 字节，短于 SHA-256 的块长，直接补零
pub(super) fn hmac_sha256(key: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for (i, k) in key.iter().enumerate() {
        ipad[i] ^= k;
        opad[i] ^= k;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    for p in parts {
        inner.update(p);
    }
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// 控制码密钥的签名：`密钥 = 随机数（8 字节）| HMAC(服务器密钥, 控制码 | 随机数) 的前 8 字节`
fn secret_mac(key: &[u8; 32], code: u32, nonce: &[u8]) -> [u8; 8] {
    secret_mac_with_domain(key, code, nonce, CODE_SECRET_DOMAIN)
}

fn secret_mac_with_domain(key: &[u8; 32], code: u32, nonce: &[u8], domain: &[u8]) -> [u8; 8] {
    let code_bytes = code.to_le_bytes();
    let mac = hmac_sha256(key, &[domain, &code_bytes, nonce]);
    mac[..8].try_into().unwrap()
}

impl Broker {
    /// 控制码 `code`、密钥 `secret` 对应的重连凭证：
    ///
    /// * 前一半是服务器用自己的密钥给控制码签的名（[`token_proof`]）：证明拿着它的控制端连上过这个控制码，
    ///   服务器重启之后也认得，被控端不在线也能验证（[`Broker::vouches`]）；
    /// * 后一半由控制码和被控端的密钥算出（[`token_auth`]）：密钥只有服务器和被控端知道，所以只能从服务器那里得到，
    ///   也不能从它反推出密钥（取回控制码要用）。被控端取回控制码时密钥不变，凭证仍然有效（包括服务器重启之后）；
    ///   换了密钥（[`ClientMsg::Rekey`]）就作废了。
    pub(super) fn resume_token(&self, code: u32, secret: &[u8; 16]) -> ResumeToken {
        let mut t = [0u8; 16];
        t[..8].copy_from_slice(&token_proof(&self.key, code));
        t[8..].copy_from_slice(&token_auth(code, secret));
        t
    }

    /// `token` 是不是本服务器给控制码 `code` 的控制端发的（不管现在还有没有效）
    pub(super) fn vouches(&self, code: u32, token: &ResumeToken) -> bool {
        ct_eq(&token[..8], &token_proof(&self.key, code))
            || ct_eq(
                &token[..8],
                &token_proof_with_domain(&self.key, code, LEGACY_RESUME_PROOF_DOMAIN),
            )
    }

    /// Whether `token` matches current secret `secret` for control code `code` (accepts new and legacy domain one major).
    pub(super) fn token_matches(&self, code: u32, secret: &[u8; 16], token: &ResumeToken) -> bool {
        let proof_ok = ct_eq(&token[..8], &token_proof(&self.key, code))
            || ct_eq(
                &token[..8],
                &token_proof_with_domain(&self.key, code, LEGACY_RESUME_PROOF_DOMAIN),
            );
        let auth_ok = ct_eq(&token[8..], &token_auth(code, secret))
            || ct_eq(
                &token[8..],
                &token_auth_with_domain(code, secret, LEGACY_RESUME_TOKEN_DOMAIN),
            );
        proof_ok && auth_ok
    }

    /// 为控制码 `code` 签发一个新的密钥（见 [`secret_mac`]）
    pub(super) fn issue_secret(&self, code: u32) -> [u8; 16] {
        let nonce: [u8; 8] = rand::random();
        let mut s = [0u8; 16];
        s[..8].copy_from_slice(&nonce);
        s[8..].copy_from_slice(&secret_mac(&self.key, code, &nonce));
        s
    }

    /// `secret` 是不是本服务器为 `code` 签发的（服务器重启之后也认得）
    /// Legacy `airhand code secret v1` signatures remain accepted for one major.
    pub(super) fn issued_here(&self, code: u32, secret: &[u8; 16]) -> bool {
        ct_eq(&secret[8..], &secret_mac(&self.key, code, &secret[..8]))
            || ct_eq(
                &secret[8..],
                &secret_mac_with_domain(&self.key, code, &secret[..8], LEGACY_CODE_SECRET_DOMAIN),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::Config;
    use std::sync::Arc;

    fn test_broker() -> Arc<Broker> {
        Broker::new(Config {
            max_sessions_per_host: 8,
            db: None,
            max_conns_per_ip: Config::DEFAULT_MAX_CONNS_PER_IP,
            new_codes_per_ip: 1000,
            connects_per_minute: 1000,
            file_limit: Some(Config::DEFAULT_FILE_LIMIT),
        })
        .unwrap()
    }

    #[test]
    fn resume_tokens_use_new_domains_and_accept_legacy() {
        let broker = test_broker();
        let code = 123_456;
        let secret = [7u8; 16];
        let token = broker.resume_token(code, &secret);
        assert!(broker.vouches(code, &token));
        assert!(broker.token_matches(code, &secret, &token));
        // Newly issued tokens use the new primary domains.
        let mut primary = [0u8; 16];
        primary[..8].copy_from_slice(&token_proof(&broker.key, code));
        primary[8..].copy_from_slice(&token_auth(code, &secret));
        assert_eq!(token, primary);
        assert_ne!(
            token_proof(&broker.key, code),
            token_proof_with_domain(&broker.key, code, LEGACY_RESUME_PROOF_DOMAIN)
        );
        assert_ne!(
            token_auth(code, &secret),
            token_auth_with_domain(code, &secret, LEGACY_RESUME_TOKEN_DOMAIN)
        );

        // Legacy-domain token is still vouched and matches the same secret.
        let mut legacy = [0u8; 16];
        legacy[..8].copy_from_slice(&token_proof_with_domain(
            &broker.key,
            code,
            LEGACY_RESUME_PROOF_DOMAIN,
        ));
        legacy[8..].copy_from_slice(&token_auth_with_domain(
            code,
            &secret,
            LEGACY_RESUME_TOKEN_DOMAIN,
        ));
        assert!(broker.vouches(code, &legacy));
        assert!(broker.token_matches(code, &secret, &legacy));
        // Wrong secret or wrong domain still fails.
        assert!(!broker.token_matches(code, &[8u8; 16], &legacy));
        assert!(!broker.vouches(code + 1, &legacy));
        assert!(!broker.vouches(code, &[0u8; 16]));
    }

    #[test]
    fn code_secrets_use_new_domain_and_accept_legacy_signatures() {
        let broker = test_broker();
        let code = 654_321;
        let issued = broker.issue_secret(code);
        assert!(broker.issued_here(code, &issued));
        let nonce = &issued[..8];
        assert_eq!(
            &issued[8..],
            &secret_mac_with_domain(&broker.key, code, nonce, CODE_SECRET_DOMAIN)
        );

        let mut legacy = [0u8; 16];
        legacy[..8].copy_from_slice(nonce);
        legacy[8..].copy_from_slice(&secret_mac_with_domain(
            &broker.key,
            code,
            nonce,
            LEGACY_CODE_SECRET_DOMAIN,
        ));
        assert!(broker.issued_here(code, &legacy));
        assert!(!broker.issued_here(code + 1, &legacy));
    }
}
