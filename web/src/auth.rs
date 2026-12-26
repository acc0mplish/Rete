//! 可选的访问密码（`RETE_WEB_PASSWORD`，旧名 `AIRHAND_WEB_PASSWORD` 兼容）。
//!
//! 用浏览器自带的 HTTP Basic 登录框（用户名随意），不需要单独的登录页。登录成功后再发一个 Cookie：
//! 并不是所有浏览器都会在 WebSocket 握手时带上 Basic 凭据，Cookie 则一定会带。
//! Cookie 的值由密码推导而来，所以服务重启后不用重新登录；改密码后旧的 Cookie 立即失效。

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, COOKIE, SET_COOKIE, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use sha2::{Digest, Sha256};

use crate::http::{App, Conn};

const COOKIE_NAME: &str = "rete_auth";
const LEGACY_COOKIE_NAME: &str = "airhand_auth";
const SESSION_DOMAIN: &[u8] = b"rete-web-session\0";
const LEGACY_SESSION_DOMAIN: &[u8] = b"airhand-web-session\0";

pub struct Auth {
    password: String,
    token: String,
    /// Legacy cookie token from `airhand-web-session\0`, accepted for one major.
    legacy_token: String,
}

impl Auth {
    pub fn new(password: String) -> Self {
        let token = session_token(SESSION_DOMAIN, &password);
        let legacy_token = session_token(LEGACY_SESSION_DOMAIN, &password);
        Self {
            password,
            token,
            legacy_token,
        }
    }

    /// 请求带着有效的 Cookie
    fn cookie_ok(&self, headers: &HeaderMap) -> bool {
        let mut ok = false;
        for pair in headers
            .get_all(COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
        {
            let Some((name, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if name != COOKIE_NAME && name != LEGACY_COOKIE_NAME {
                continue;
            }
            if same(value, &self.token) || same(value, &self.legacy_token) {
                ok = true;
            }
        }
        ok
    }

    /// `None`：没有提供密码；`Some(ok)`：提供了，是否正确
    fn basic(&self, headers: &HeaderMap) -> Option<bool> {
        let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
        let (scheme, encoded) = value.trim().split_once(' ')?;
        if !scheme.eq_ignore_ascii_case("basic") {
            return None;
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .ok()?;
        let decoded = String::from_utf8_lossy(&decoded);
        // 用户名随意，只看密码
        let password = decoded.split_once(':').map_or("", |(_, p)| p);
        Some(same(password, &self.password))
    }

    fn set_cookie(&self, secure: bool) -> HeaderValue {
        let secure = if secure { "; Secure" } else { "" };
        HeaderValue::from_str(&format!(
            "{COOKIE_NAME}={}; Path=/; HttpOnly; SameSite=Strict{secure}",
            self.token
        ))
        .expect("valid cookie")
    }
}

/// 中间件：没有设置密码时直接放行
pub async fn check(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let Some(auth) = &app.auth else {
        return next.run(req).await;
    };
    if auth.cookie_ok(req.headers()) {
        return next.run(req).await;
    }
    match auth.basic(req.headers()) {
        Some(true) => {
            let secure = req.extensions().get::<Conn>().is_some_and(|c| c.tls);
            let mut res = next.run(req).await;
            res.headers_mut()
                .append(SET_COOKIE, auth.set_cookie(secure));
            res
        }
        Some(false) => {
            // 密码错误：放慢一点，让暴力猜测更难
            tokio::time::sleep(Duration::from_millis(500)).await;
            unauthorized()
        }
        None => unauthorized(),
    }
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(
            WWW_AUTHENTICATE,
            HeaderValue::from_static(r#"Basic realm="Rete", charset="UTF-8""#),
        )],
        "Rete: password required",
    )
        .into_response()
}

/// 比较时间与内容无关（先各自取哈希，再逐字节比较）
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a.as_bytes()), Sha256::digest(b.as_bytes()));
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn session_token(domain: &[u8], password: &str) -> String {
    hex(&Sha256::digest(
        [domain, password.as_bytes()].concat(),
    ))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(axum::http::HeaderName, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(k.clone(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn basic_and_cookie() {
        let auth = Auth::new("s3cret:x".into());
        let basic = |user_pass: &str| {
            let enc = base64::engine::general_purpose::STANDARD.encode(user_pass);
            auth.basic(&headers(&[(AUTHORIZATION, &format!("Basic {enc}"))]))
        };
        assert_eq!(basic("anyone:s3cret:x"), Some(true));
        assert_eq!(basic(":s3cret:x"), Some(true));
        assert_eq!(basic("anyone:wrong"), Some(false));
        assert_eq!(basic("no-colon"), Some(false));
        assert_eq!(auth.basic(&headers(&[(AUTHORIZATION, "Bearer x")])), None);
        assert_eq!(auth.basic(&HeaderMap::new()), None);

        let cookie = auth.set_cookie(true);
        let cookie = cookie.to_str().unwrap();
        assert!(cookie.ends_with("; Secure"), "{cookie}");
        let pair = cookie.split(';').next().unwrap();
        assert!(auth.cookie_ok(&headers(&[(COOKIE, &format!("a=b; {pair}; c=d"))])));
        assert!(cookie.starts_with("rete_auth="), "{cookie}");
        assert!(!auth.cookie_ok(&headers(&[(COOKIE, "rete_auth=nope")])));
        assert!(!auth.cookie_ok(&headers(&[(COOKIE, "airhand_auth=nope")])));
        assert!(!auth.cookie_ok(&HeaderMap::new()));
        // 换了密码，旧 Cookie 失效
        assert!(!Auth::new("other".into()).cookie_ok(&headers(&[(COOKIE, pair)])));
    }

    #[test]
    fn accepts_legacy_cookie_and_session_domain_for_one_major() {
        let password = "s3cret:x";
        let auth = Auth::new(password.into());
        let new_token = session_token(SESSION_DOMAIN, password);
        let legacy_token = session_token(LEGACY_SESSION_DOMAIN, password);
        assert_ne!(new_token, legacy_token);
        // New primary cookie name with the new session domain.
        assert!(auth.cookie_ok(&headers(&[(COOKIE, &format!("rete_auth={new_token}"))])));
        // Legacy cookie name and/or legacy session domain remain accepted for one major.
        assert!(auth.cookie_ok(&headers(&[(
            COOKIE,
            &format!("x=y; airhand_auth={legacy_token}; z=w")
        )])));
        assert!(auth.cookie_ok(&headers(&[(COOKIE, &format!("airhand_auth={new_token}"))])));
        assert!(auth.cookie_ok(&headers(&[(COOKIE, &format!("rete_auth={legacy_token}"))])));
        // A different cookie name does not match.
        assert!(!auth.cookie_ok(&headers(&[(COOKIE, "other_auth=nope")])));
    }
}
