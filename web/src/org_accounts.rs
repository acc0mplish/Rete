//! Optional organization accounts for the web console.
//!
//! Enabled only when `RETE_WEB_ORG_ACCOUNTS` points at an admin-managed JSON
//! account file and `RETE_WEB_PRIVATE_ORIGIN` (with its password/TLS
//! requirements) is configured. Personal mode is unaffected.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, bail};
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Extension, Request};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, ORIGIN, SET_COOKIE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::watch;

use crate::http::Conn;

const ENV_ACCOUNTS: &str = "RETE_WEB_ORG_ACCOUNTS";
const ENV_PRIVATE_ORIGIN: &str = "RETE_WEB_PRIVATE_ORIGIN";
const ENV_PASSWORD: &str = "RETE_WEB_PASSWORD";
const ENV_ROOT: &str = "RETE_WEB_ROOT";
const DEFAULT_ROOT: &str = "../client/dist";

const COOKIE_NAME: &str = "__Host-rete_org_session";
const TTL_SECS: u64 = 8 * 60 * 60;
const TTL: Duration = Duration::from_secs(TTL_SECS);

const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_ACCOUNTS: usize = 1024;
const MAX_ID_LEN: usize = 128;
const MAX_LABEL_LEN: usize = 256;
const MAX_TOKEN_LEN: usize = 256;
const MAX_JSON_BODY: usize = 4096;

const SESSION_PATH: &str = "/organization/session";
const LOGIN_PATH: &str = "/organization/login";
const LOGOUT_PATH: &str = "/organization/logout";

pub(crate) struct Accounts {
    accounts: Vec<Account>,
    state: Mutex<State>,
}

struct Account {
    id: String,
    label: String,
    token_sha256: [u8; 32],
    identity: rete_link::secure::Identity,
}

struct State {
    sessions: HashMap<String, Session>,
}

struct Session {
    account: usize,
    revision: String,
    cookie_sha256: [u8; 32],
    expires: tokio::time::Instant,
    revoked: watch::Sender<bool>,
}

pub(crate) struct Viewer {
    pub identity: rete_link::secure::Identity,
    pub revoked: watch::Receiver<bool>,
    pub expires: tokio::time::Instant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountConfig {
    id: String,
    label: String,
    #[serde(rename = "tokenSha256")]
    token_sha256: String,
}

#[derive(Serialize)]
struct UserDto {
    id: String,
    label: String,
    revision: String,
}

#[derive(Serialize)]
struct SessionBody {
    user: Option<UserDto>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginRequest {
    id: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LogoutRequest {}

struct LoginGrant {
    user: UserDto,
    cookie: String,
}

impl Accounts {
    pub(crate) fn load() -> anyhow::Result<Option<Arc<Accounts>>> {
        let Some(path) = resolve_accounts_path(std::env::var_os(ENV_ACCOUNTS))? else {
            return Ok(None);
        };

        let private_origin = std::env::var_os(ENV_PRIVATE_ORIGIN)
            .ok_or_else(|| anyhow::anyhow!("{ENV_ACCOUNTS} requires {ENV_PRIVATE_ORIGIN}"))?;
        let private_origin = private_origin.to_string_lossy();
        let private_origin = private_origin.trim();
        if private_origin.is_empty()
            || private_origin == "0"
            || private_origin.eq_ignore_ascii_case("false")
            || private_origin.eq_ignore_ascii_case("off")
        {
            bail!("{ENV_ACCOUNTS} requires {ENV_PRIVATE_ORIGIN}");
        }
        if !matches!(std::env::var_os(ENV_PASSWORD), Some(value) if !value.is_empty()) {
            bail!("{ENV_ACCOUNTS} requires {ENV_PASSWORD}");
        }

        let path = prepare_config_file(&path, &web_root())?;
        let file = std::fs::File::open(&path)
            .map_err(|_| anyhow::anyhow!("organization accounts file is not accessible"))?;
        let metadata = file
            .metadata()
            .map_err(|_| anyhow::anyhow!("organization accounts file is not accessible"))?;
        if !metadata.is_file() {
            bail!("organization accounts path is not a regular file");
        }
        check_file_permissions(&metadata)?;
        if metadata.len() > MAX_CONFIG_BYTES {
            bail!("organization accounts file is too large");
        }
        let mut bytes = Vec::new();
        let mut limited = file.take(MAX_CONFIG_BYTES + 1);
        limited
            .read_to_end(&mut bytes)
            .map_err(|_| anyhow::anyhow!("organization accounts file could not be read"))?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            bail!("organization accounts file is too large");
        }

        let entries: Vec<AccountConfig> =
            serde_json::from_slice(&bytes).context("invalid organization accounts JSON")?;
        if entries.len() > MAX_ACCOUNTS {
            bail!("too many organization accounts");
        }

        let mut accounts = Vec::with_capacity(entries.len());
        let mut ids = HashSet::new();
        let mut hashes = HashSet::new();
        for (index, entry) in entries.into_iter().enumerate() {
            if entry.id.is_empty()
                || entry.id.len() > MAX_ID_LEN
                || entry.id.chars().any(char::is_control)
            {
                bail!("invalid organization account id at index {index}");
            }
            if entry.label.len() > MAX_LABEL_LEN
                || entry.label.chars().any(char::is_control)
            {
                bail!("invalid organization account label at index {index}");
            }
            let token_sha256 = decode_hex_32(&entry.token_sha256).ok_or_else(|| {
                anyhow::anyhow!("invalid organization account token hash at index {index}")
            })?;
            if !ids.insert(entry.id.clone()) {
                bail!("duplicate organization account id");
            }
            if !hashes.insert(token_sha256) {
                bail!("duplicate organization account token hash");
            }
            accounts.push(Account {
                id: entry.id,
                label: entry.label,
                token_sha256,
                identity: rete_link::secure::Identity::generate(),
            });
        }

        Ok(Some(Arc::new(Accounts {
            accounts,
            state: Mutex::new(State {
                sessions: HashMap::new(),
            }),
        })))
    }

    pub(crate) fn viewer(&self, headers: &HeaderMap, query: Option<&str>) -> Option<Viewer> {
        let cookie = parse_org_cookie(headers).ok()??;
        let revision = parse_viewer_revision(query)?;
        let cookie_hash = cookie_digest(&cookie);
        let key = hex(&cookie_hash);
        let mut state = self.lock();
        let now = tokio::time::Instant::now();

        let expired = {
            let session = state.sessions.get(&key)?;
            if !constant_time_eq(&session.cookie_sha256, &cookie_hash) {
                return None;
            }
            if !constant_time_eq(session.revision.as_bytes(), revision.as_bytes()) {
                return None;
            }
            if now >= session.expires {
                true
            } else {
                let Some(account) = self.accounts.get(session.account) else {
                    return None;
                };
                let mut revoked = session.revoked.subscribe();
                let _ = revoked.borrow_and_update();
                return Some(Viewer {
                    identity: account.identity.clone(),
                    revoked,
                    expires: session.expires,
                });
            }
        };

        if expired {
            if let Some(session) = state.sessions.remove(&key) {
                let _ = session.revoked.send_replace(true);
            }
        }
        None
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn session_user(&self, headers: &HeaderMap) -> Result<Option<UserDto>, ()> {
        let Some(cookie) = parse_org_cookie(headers)? else {
            return Ok(None);
        };
        let cookie_hash = cookie_digest(&cookie);
        let key = hex(&cookie_hash);
        let mut state = self.lock();
        let now = tokio::time::Instant::now();

        let expired = {
            let Some(session) = state.sessions.get(&key) else {
                return Ok(None);
            };
            if !constant_time_eq(&session.cookie_sha256, &cookie_hash) {
                return Ok(None);
            }
            if now >= session.expires {
                true
            } else {
                let Some(account) = self.accounts.get(session.account) else {
                    return Ok(None);
                };
                return Ok(Some(UserDto {
                    id: account.id.clone(),
                    label: account.label.clone(),
                    revision: session.revision.clone(),
                }));
            }
        };

        if expired {
            if let Some(session) = state.sessions.remove(&key) {
                let _ = session.revoked.send_replace(true);
            }
        }
        Ok(None)
    }

    fn login(
        self: &Arc<Self>,
        id: &str,
        token: &str,
        current_cookie: Option<&str>,
    ) -> Option<LoginGrant> {
        if id.is_empty()
            || id.len() > MAX_ID_LEN
            || id.chars().any(char::is_control)
            || token.is_empty()
            || token.len() > MAX_TOKEN_LEN
            || !token.is_ascii()
            || token.bytes().any(|b| b <= 0x20 || b == 0x7f)
        {
            return None;
        }

        let digest = sha256(token.as_bytes());
        let mut found = None;
        for (index, account) in self.accounts.iter().enumerate() {
            if account.id == id && constant_time_eq(&digest, &account.token_sha256) {
                found = Some(index);
            }
        }
        let index = found?;

        let now = tokio::time::Instant::now();
        let expires = now + TTL;
        let mut state = self.lock();

        // A successful login replaces the browser's previous session.
        if let Some(value) = current_cookie {
            if is_lower_hex_64(value) {
                let key = cookie_key(value);
                if let Some(old) = state.sessions.remove(&key) {
                    let _ = old.revoked.send_replace(true);
                }
            }
        }
        // ...and all previous logins for the same account.
        let same_account: Vec<String> = state
            .sessions
            .iter()
            .filter_map(|(key, session)| (session.account == index).then(|| key.clone()))
            .collect();
        for key in same_account {
            if let Some(old) = state.sessions.remove(&key) {
                let _ = old.revoked.send_replace(true);
            }
        }

        let mut revision = hex(&random_bytes::<32>());
        while state
            .sessions
            .values()
            .any(|session| constant_time_eq(session.revision.as_bytes(), revision.as_bytes()))
        {
            revision = hex(&random_bytes::<32>());
        }

        let mut cookie = hex(&random_bytes::<32>());
        let mut cookie_hash = cookie_digest(&cookie);
        let mut key = hex(&cookie_hash);
        while state.sessions.contains_key(&key) {
            cookie = hex(&random_bytes::<32>());
            cookie_hash = cookie_digest(&cookie);
            key = hex(&cookie_hash);
        }

        let account = &self.accounts[index];
        let user = UserDto {
            id: account.id.clone(),
            label: account.label.clone(),
            revision,
        };
        let (revoked, _) = watch::channel(false);
        state.sessions.insert(
            key.clone(),
            Session {
                account: index,
                revision: user.revision.clone(),
                cookie_sha256: cookie_hash,
                expires,
                revoked,
            },
        );
        drop(state);

        self.spawn_expiry(key, expires);
        Some(LoginGrant { user, cookie })
    }

    fn logout(&self, cookie_value: &str) -> bool {
        if !is_lower_hex_64(cookie_value) {
            return false;
        }
        let digest = cookie_digest(cookie_value);
        let key = hex(&digest);
        let mut state = self.lock();

        let expired = {
            let Some(session) = state.sessions.get(&key) else {
                return false;
            };
            if !constant_time_eq(&session.cookie_sha256, &digest) {
                return false;
            }
            tokio::time::Instant::now() >= session.expires
        };
        let Some(session) = state.sessions.remove(&key) else {
            return false;
        };
        let _ = session.revoked.send_replace(true);
        !expired
    }

    fn spawn_expiry(self: &Arc<Self>, key: String, expires: tokio::time::Instant) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let accounts = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            let mut state = accounts.lock();
            let expired = state
                .sessions
                .get(&key)
                .is_some_and(|session| session.expires <= tokio::time::Instant::now());
            if expired {
                if let Some(session) = state.sessions.remove(&key) {
                    let _ = session.revoked.send_replace(true);
                }
            }
        });
    }
}

fn resolve_accounts_path(raw: Option<OsString>) -> anyhow::Result<Option<PathBuf>> {
    match raw {
        None => Ok(None),
        Some(raw) if raw.is_empty() => bail!("{ENV_ACCOUNTS} is set but empty"),
        Some(raw) => Ok(Some(PathBuf::from(raw))),
    }
}

fn web_root() -> PathBuf {
    std::env::var(ENV_ROOT)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_ROOT))
}

fn config_path_guard(canonical_config: &Path, canonical_root: &Path) -> anyhow::Result<()> {
    if canonical_config.starts_with(canonical_root) {
        bail!("organization accounts file must be outside {ENV_ROOT}");
    }
    Ok(())
}

#[cfg(unix)]
fn mode_is_private(mode: u32) -> bool {
    mode & 0o077 == 0
}

#[cfg(unix)]
fn check_file_permissions(metadata: &std::fs::Metadata) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if !mode_is_private(metadata.permissions().mode()) {
        bail!("organization accounts file has insecure permissions");
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_file_permissions(_metadata: &std::fs::Metadata) -> anyhow::Result<()> {
    Ok(())
}

fn prepare_config_file(path: &Path, root: &Path) -> anyhow::Result<PathBuf> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|_| anyhow::anyhow!("organization accounts file is not accessible"))?;
    if metadata.file_type().is_symlink() {
        bail!("organization accounts file must not be a symlink");
    }
    if !metadata.is_file() {
        bail!("organization accounts path is not a regular file");
    }
    check_file_permissions(&metadata)?;
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| anyhow::anyhow!("organization accounts file is not accessible"))?;
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|_| anyhow::anyhow!("{ENV_ROOT} is not accessible"))?;
    config_path_guard(&canonical, &canonical_root)?;
    Ok(canonical)
}

pub(crate) fn routes(accounts: Arc<Accounts>) -> Router<Arc<crate::http::App>> {
    Router::new()
        .route(SESSION_PATH, get(session))
        .route(LOGIN_PATH, post(login))
        .route(LOGOUT_PATH, post(logout))
        .layer(middleware::from_fn(guard))
        .layer(Extension(accounts))
}

async fn guard(req: Request, next: Next) -> Response {
    let tls = req.extensions().get::<Conn>().map(|conn| conn.tls);
    let require_origin = req.method() == Method::POST;
    let allowed = tls != Some(false) && origin_permits(req.headers(), require_origin, tls);
    let mut response = if allowed {
        next.run(req).await
    } else {
        error_response(StatusCode::FORBIDDEN, "forbidden")
    };
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

async fn session(
    Extension(accounts): Extension<Arc<Accounts>>,
    headers: HeaderMap,
) -> Response {
    match accounts.session_user(&headers) {
        Ok(Some(user)) => json_response(StatusCode::OK, &SessionBody { user: Some(user) }),
        Ok(None) => json_response(StatusCode::OK, &SessionBody { user: None }),
        Err(()) => error_response(StatusCode::BAD_REQUEST, "malformed_cookie"),
    }
}

async fn login(
    Extension(accounts): Extension<Arc<Accounts>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !exact_json_content_type(&headers) {
        return error_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content_type");
    }
    if body.len() > MAX_JSON_BODY {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large");
    }
    let Ok(input) = serde_json::from_slice::<LoginRequest>(&body) else {
        return error_response(StatusCode::BAD_REQUEST, "invalid_json");
    };
    if input.id.is_empty()
        || input.id.len() > MAX_ID_LEN
        || input.id.chars().any(char::is_control)
        || input.token.is_empty()
        || input.token.len() > MAX_TOKEN_LEN
        || !input.token.is_ascii()
        || input.token.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let current_cookie = match parse_org_cookie(&headers) {
        Ok(value) => value,
        Err(()) => return error_response(StatusCode::BAD_REQUEST, "malformed_cookie"),
    };
    let Some(grant) = accounts.login(&input.id, &input.token, current_cookie.as_deref()) else {
        return error_response(StatusCode::UNAUTHORIZED, "invalid_credentials");
    };
    let mut response = json_response(
        StatusCode::OK,
        &SessionBody {
            user: Some(grant.user),
        },
    );
    response
        .headers_mut()
        .insert(SET_COOKIE, set_cookie_header(&grant.cookie, Some(TTL_SECS)));
    response
}

async fn logout(
    Extension(accounts): Extension<Arc<Accounts>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !exact_json_content_type(&headers) {
        return error_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content_type");
    }
    if body.len() > MAX_JSON_BODY {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large");
    }
    if serde_json::from_slice::<LogoutRequest>(&body).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "invalid_json");
    }
    let cookie = match parse_org_cookie(&headers) {
        Ok(Some(value)) => value,
        Ok(None) => return error_response(StatusCode::UNAUTHORIZED, "not_signed_in"),
        Err(()) => return error_response(StatusCode::BAD_REQUEST, "malformed_cookie"),
    };
    if !accounts.logout(&cookie) {
        return error_response(StatusCode::UNAUTHORIZED, "not_signed_in");
    }
    let mut response = json_response(StatusCode::OK, &SessionBody { user: None });
    response
        .headers_mut()
        .insert(SET_COOKIE, set_cookie_header("", Some(0)));
    response
}

fn origin_permits(headers: &HeaderMap, require_origin: bool, tls: Option<bool>) -> bool {
    let hosts: Vec<_> = headers.get_all(HOST).iter().collect();
    let origins: Vec<_> = headers.get_all(ORIGIN).iter().collect();
    if hosts.len() > 1 || origins.len() > 1 {
        return false;
    }
    if origins.is_empty() {
        if require_origin {
            return false;
        }
        return match hosts.first() {
            Some(value) => value.to_str().ok().is_some_and(valid_host),
            None => true,
        };
    }
    let Some(host) = hosts.first().and_then(|value| value.to_str().ok()) else {
        return false;
    };
    if !valid_host(host) {
        return false;
    }
    let Some(origin) = origins[0].to_str().ok() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let origin = origin.to_ascii_lowercase();
    match tls {
        Some(true) => origin == format!("https://{host}"),
        Some(false) => origin == format!("http://{host}"),
        None => origin == format!("https://{host}") || origin == format!("http://{host}"),
    }
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 255 || host.contains('@') || host.contains(',') {
        return false;
    }
    if host
        .bytes()
        .any(|b| b <= 0x20 || b == 0x7f || matches!(b, b'/' | b'\\' | b'?' | b'#'))
    {
        return false;
    }
    host.parse::<axum::http::uri::Authority>().is_ok()
}

fn exact_json_content_type(headers: &HeaderMap) -> bool {
    if headers.get_all(CONTENT_TYPE).iter().count() != 1 {
        return false;
    }
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.trim() == "application/json")
}

fn parse_org_cookie(headers: &HeaderMap) -> Result<Option<String>, ()> {
    let mut found: Option<String> = None;
    for value in headers.get_all(COOKIE).iter() {
        let value = value.to_str().map_err(|_| ())?;
        if value.trim().is_empty() {
            return Err(());
        }
        for pair in value.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                return Err(());
            }
            let (name, value) = pair.split_once('=').ok_or(())?;
            if !valid_cookie_name(name) || !valid_cookie_value(value) {
                return Err(());
            }
            if name == COOKIE_NAME {
                if found.is_some() {
                    return Err(());
                }
                if !is_lower_hex_64(value) {
                    return Err(());
                }
                found = Some(value.to_owned());
            }
        }
    }
    Ok(found)
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn valid_cookie_value(value: &str) -> bool {
    value.len() <= 4096
        && value.bytes().all(|b| {
            (0x21..=0x7e).contains(&b) && !matches!(b, b';' | b'"' | b'\\' | b',')
        })
}

fn parse_viewer_revision(query: Option<&str>) -> Option<&str> {
    let query = query?;
    if query.is_empty() || query.len() > 256 {
        return None;
    }
    let mut revision = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            return None;
        }
        let (key, value) = pair.split_once('=')?;
        if key != "viewer" || revision.is_some() || !is_lower_hex_64(value) {
            return None;
        }
        revision = Some(value);
    }
    revision
}

fn json_response<T: Serialize>(status: StatusCode, body: &T) -> Response {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut response = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| Response::new(Body::empty()));
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn error_response(status: StatusCode, code: &'static str) -> Response {
    json_response(status, &serde_json::json!({ "error": code }))
}

fn set_cookie_header(value: &str, max_age: Option<u64>) -> HeaderValue {
    let mut cookie = format!("{COOKIE_NAME}={value}; Path=/; HttpOnly; Secure; SameSite=Strict");
    if let Some(max_age) = max_age {
        cookie.push_str(&format!("; Max-Age={max_age}"));
    }
    HeaderValue::from_str(&cookie).expect("valid cookie header")
}

fn cookie_digest(value: &str) -> [u8; 32] {
    sha256(value.as_bytes())
}

fn cookie_key(value: &str) -> String {
    hex(&cookie_digest(value))
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut out)
        .expect("secure random source unavailable");
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn is_lower_hex_64(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 64
        && bytes
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn decode_hex_32(value: &str) -> Option<[u8; 32]> {
    let bytes = value.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(bytes[index * 2])?;
        let lo = hex_nibble(bytes[index * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "rete-org-accounts-test-{}-{}-{}",
            std::process::id(),
            id,
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn empty_env_is_rejected_and_unset_stays_disabled() {
        assert!(resolve_accounts_path(None).unwrap().is_none());
        assert!(resolve_accounts_path(Some(OsString::new())).is_err());
        let path = resolve_accounts_path(Some(OsString::from("/tmp/accounts.json")))
            .unwrap()
            .unwrap();
        assert_eq!(path, PathBuf::from("/tmp/accounts.json"));
    }

    #[test]
    fn path_guard_rejects_config_inside_root() {
        let root = Path::new("/srv/rete/client/dist");
        assert!(config_path_guard(Path::new("/srv/rete/accounts.json"), root).is_ok());
        assert!(
            config_path_guard(Path::new("/srv/rete/client/dist2/accounts.json"), root).is_ok()
        );
        assert!(
            config_path_guard(Path::new("/srv/rete/client/dist/accounts.json"), root).is_err()
        );
        assert!(config_path_guard(root, root).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn mode_must_deny_group_and_others() {
        assert!(mode_is_private(0o600));
        assert!(mode_is_private(0o400));
        assert!(!mode_is_private(0o640));
        assert!(!mode_is_private(0o604));
        assert!(!mode_is_private(0o660));
    }

    #[cfg(unix)]
    #[test]
    fn config_file_must_be_private_regular_and_outside_root() {
        use std::os::unix::fs::PermissionsExt;
        let base = temp_dir("config");
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();

        let outside = base.join("accounts.json");
        std::fs::write(&outside, b"[]").unwrap();
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(prepare_config_file(&outside, &root).is_err());

        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            prepare_config_file(&outside, &root).unwrap(),
            std::fs::canonicalize(&outside).unwrap()
        );

        let inside = root.join("accounts.json");
        std::fs::write(&inside, b"[]").unwrap();
        std::fs::set_permissions(&inside, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(prepare_config_file(&inside, &root).is_err());

        let link = base.join("link.json");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(prepare_config_file(&link, &root).is_err());

        let dir = base.join("dir.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(prepare_config_file(&dir, &root).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}
