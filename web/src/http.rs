//! HTTP(S) 服务：控制台网页（静态文件）+ WebSocket（`/ws`）。
//!
//! 同一个端口同时支持 HTTP 和 HTTPS：看连接的第一个字节，是 TLS 握手（0x16）就按 HTTPS 处理。
//! 本机用 `http://localhost:端口`（浏览器把 localhost 当作安全页面），其它电脑用 `https://地址:端口`。

use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
    X_FRAME_OPTIONS,
};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use hyper::body::Incoming;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use rete_link::LinkConfig;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;
use tower_http::services::ServeDir;
use tracing::{debug, warn};

use crate::auth::{self, Auth};
use crate::console;
use crate::private_origin::share;
use crate::{enrollment, trust};

const MANAGEMENT_TRUST_PATH: &str = "/api/management/trust";
const ORGANIZATION_PATHS: [&str; 3] = [
    "/organization/session",
    "/organization/login",
    "/organization/logout",
];

pub struct App {
    pub link: Arc<LinkConfig>,
    pub organization_trust: Option<enrollment::OrganizationTrust>,
    pub relay_trust_file: Option<Arc<trust::FileTrust>>,
    pub auth: Option<Auth>,
    /// 网页控制台的身份（端到端加密，见 [`crate::identity`]）：所有标签页共用，配对过的电脑靠它认出这个控制台
    pub identity: rete_link::secure::Identity,
    /// Base or white-label identity from the optional build plan.
    pub branding: Arc<crate::branding::Branding>,
}

/// 连接信息（放在请求的 extensions 里）
#[derive(Debug, Clone, Copy)]
pub struct Conn {
    /// 是否是 HTTPS
    pub tls: bool,
}

/// 与桌面版（`client/src-tauri/tauri.conf.json`）相同的内容安全策略；`connect-src 'self'` 包括同源的 WebSocket
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

pub fn router(app: Arc<App>, root: &Path) -> Router {
    router_with_accounts(app, root, None)
}

pub fn router_with_accounts(
    app: Arc<App>,
    root: &Path,
    accounts: Option<Arc<crate::org_accounts::Accounts>>,
) -> Router {
    let ws = match accounts.as_ref() {
        Some(accounts) => get(console::upgrade).layer(axum::Extension(accounts.clone())),
        None => get(console::upgrade),
    };
    let mut router = Router::new()
        .route(MANAGEMENT_TRUST_PATH, get(management_trust))
        .route(
            share::PATH,
            get(share::entry)
                .head(share::method_not_allowed)
                .fallback(share::method_not_allowed),
        )
        .route("/ws", ws)
        .fallback_service(ServeDir::new(root));
    if let Some(accounts) = accounts {
        router = router.merge(crate::org_accounts::routes(accounts));
    }
    router
        .layer(middleware::from_fn_with_state(app.clone(), auth::check))
        .layer(middleware::from_fn_with_state(
            app.clone(),
            share::availability,
        ))
        .layer(middleware::from_fn(headers))
        .with_state(app)
}

async fn management_trust(State(app): State<Arc<App>>) -> Response {
    if app.auth.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let relay = trust::relay_status(&app.link, app.relay_trust_file.as_deref());
    let (organization_registration, reason) =
        enrollment::trust_status(app.organization_trust.as_ref());
    let status = serde_json::json!({
        "relay_pin": relay,
        "organization_registration": organization_registration,
    });
    let mut response = ([(CONTENT_TYPE, "application/json")], status.to_string()).into_response();
    if let Some(reason) = reason {
        response.headers_mut().insert(
            "rete-admin-revocation-reason",
            axum::http::HeaderValue::from_static(reason),
        );
    }
    response
}

async fn headers(req: Request, next: Next) -> Response {
    // Vite 输出的 assets/ 文件名里带内容哈希，可以一直缓存；其它（index.html）每次都检查
    let immutable = req.uri().path().contains("/assets/");
    let path = req.uri().path();
    let no_store = matches!(path, MANAGEMENT_TRUST_PATH | share::PATH)
        || ORGANIZATION_PATHS.contains(&path);
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        CACHE_CONTROL,
        HeaderValue::from_static(if no_store {
            "no-store"
        } else if immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        }),
    );
    res
}

pub async fn serve(
    listener: TcpListener,
    router: Router,
    tls: TlsAcceptor,
    shutdown: impl Future<Output = ()>,
) {
    tokio::pin!(shutdown);
    loop {
        let (tcp, peer) = tokio::select! {
            r = listener.accept() => match r {
                Ok(c) => c,
                Err(e) => {
                    // 例如文件描述符用完了：稍等再试，不要空转
                    warn!("accepting a connection failed: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            _ = &mut shutdown => return,
        };
        tokio::spawn(connection(tcp, peer, router.clone(), tls.clone()));
    }
}

async fn connection(tcp: TcpStream, peer: SocketAddr, router: Router, tls: TlsAcceptor) {
    // 输入事件、画面确认都是小消息，不能被 Nagle 算法攒着
    let _ = tcp.set_nodelay(true);
    let mut first = [0u8; 1];
    match tokio::time::timeout(HANDSHAKE_TIMEOUT, tcp.peek(&mut first)).await {
        Ok(Ok(1..)) => {}
        _ => return,
    }
    if first[0] == 0x16 {
        match tokio::time::timeout(HANDSHAKE_TIMEOUT, tls.accept(tcp)).await {
            Ok(Ok(stream)) => http1(stream, peer, true, router).await,
            // 多半是浏览器还不信任自签名证书，用户确认之后会重新连接
            Ok(Err(e)) => debug!(%peer, "TLS handshake failed: {e}"),
            Err(_) => debug!(%peer, "TLS handshake timed out"),
        }
    } else {
        http1(tcp, peer, false, router).await;
    }
}

async fn http1<I>(io: I, peer: SocketAddr, tls: bool, router: Router)
where
    I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = router.map_request(move |mut req: Request<Incoming>| {
        req.extensions_mut().insert(ConnectInfo(peer));
        req.extensions_mut().insert(Conn { tls });
        req
    });
    let conn = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(30))
        .serve_connection(TokioIo::new(io), TowerToHyperService::new(service))
        .with_upgrades();
    if let Err(e) = conn.await {
        debug!(%peer, "HTTP connection ended: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::Method;
    use axum::http::header::{AUTHORIZATION, COOKIE, SET_COOKIE};
    use rete_link::net::{MemoryTrust, TrustStore};
    use serde_json::{Value, json};

    const RELAY: &str = "private-relay.example:4433";
    const BASIC: &str = "Basic dXNlcjpzZWNyZXQ=";

    fn trust_router(
        link: LinkConfig,
        auth: Option<Auth>,
        organization_trust: Option<enrollment::OrganizationTrust>,
    ) -> Router {
        router(
            Arc::new(App {
                link: Arc::new(link),
                relay_trust_file: None,
                organization_trust,
                auth,
                identity: rete_link::secure::Identity::generate(),
                branding: Arc::new(crate::branding::Branding::base()),
            }),
            Path::new("."),
        )
    }

    async fn send(router: &Router, request: axum::http::request::Builder) -> Response {
        let response = router
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        response
    }

    fn assert_status(body: Value, source: &str, status: &str) {
        assert_eq!(
            body,
            json!({
                "relay_pin": { "source": source, "status": status },
                "organization_registration": {
                    "pin": { "status": "not_configured", "verified": false },
                    "certificate": { "status": "not_configured", "verified": false },
                    "registration_allowed": false,
                    "block_reason": "verified_organization_trust_required",
                    "auto_registration_allowed": false,
                },
            })
        );
    }

    async fn body(response: Response) -> Value {
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_TYPE], "application/json");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn management_trust_uses_console_auth_and_requires_it_to_be_configured() {
        let link = LinkConfig::new(RELAY, &"ab".repeat(32), "private identity", "test").unwrap();
        let request = || axum::http::Request::builder().uri(MANAGEMENT_TRUST_PATH);
        let disabled = trust_router(link.clone(), None, None);
        assert_eq!(
            send(&disabled, request()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            send(&disabled, request().header(AUTHORIZATION, BASIC))
                .await
                .status(),
            StatusCode::NOT_FOUND
        );

        let enabled = trust_router(link, Some(Auth::new("secret".into())), None);
        assert_eq!(
            send(&enabled, request()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&enabled, request().header(COOKIE, "rete_auth=forged"))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(
                &enabled,
                request().header(AUTHORIZATION, "Basic dXNlcjp3cm9uZw==")
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        let response = send(&enabled, request().header(AUTHORIZATION, BASIC)).await;
        let cookie = response.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        assert_status(body(response).await, "configured_fingerprint", "configured");
        let response = send(&enabled, request().header(COOKIE, cookie)).await;
        assert_status(body(response).await, "configured_fingerprint", "configured");
        assert_eq!(
            send(
                &enabled,
                request().method(Method::POST).header(AUTHORIZATION, BASIC)
            )
            .await
            .status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[tokio::test]
    async fn configured_organization_trust_requires_auth_and_returns_only_status() {
        let link = LinkConfig::new(RELAY, &"ab".repeat(32), "private identity", "test").unwrap();
        let request = || axum::http::Request::builder().uri(MANAGEMENT_TRUST_PATH);
        let trust = || Some(enrollment::tests::signed_trust(u64::MAX));

        let disabled = trust_router(link.clone(), None, trust());
        assert_eq!(
            send(&disabled, request().header(AUTHORIZATION, BASIC))
                .await
                .status(),
            StatusCode::NOT_FOUND,
        );
        let enabled = trust_router(link, Some(Auth::new("secret".into())), trust());
        assert_eq!(
            send(&enabled, request()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let response = send(&enabled, request().header(AUTHORIZATION, BASIC)).await;
        assert!(
            !response
                .headers()
                .contains_key("rete-admin-revocation-reason")
        );
        assert_eq!(
            body(response).await,
            json!({
                "relay_pin": { "source": "configured_fingerprint", "status": "configured" },
                "organization_registration": {
                    "pin": { "status": "configured", "verified": false },
                    "certificate": { "status": "verified", "verified": true },
                    "registration_allowed": false,
                    "auto_registration_allowed": false,
                    "block_reason": "registration_unavailable",
                },
            }),
        );
    }

    #[tokio::test]
    async fn revoked_admin_status_preserves_json_contract_and_returns_only_reason_code() {
        let link = LinkConfig::new(RELAY, &"ab".repeat(32), "private identity", "test").unwrap();
        let issued_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let router = trust_router(
            link,
            Some(Auth::new("secret".into())),
            Some(enrollment::tests::revoked_trust(issued_at)),
        );
        let request = || axum::http::Request::builder().uri(MANAGEMENT_TRUST_PATH);
        let denied = send(&router, request()).await;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert!(
            !denied
                .headers()
                .contains_key("rete-admin-revocation-reason")
        );

        let response = send(&router, request().header(AUTHORIZATION, BASIC)).await;
        assert_eq!(
            response.headers()["rete-admin-revocation-reason"],
            "admin_key_revoked"
        );
        assert_eq!(
            body(response).await,
            json!({
                "relay_pin": { "source": "configured_fingerprint", "status": "configured" },
                "organization_registration": {
                    "pin": { "status": "configured", "verified": false },
                    "certificate": { "status": "invalid", "verified": false },
                    "registration_allowed": false,
                    "auto_registration_allowed": false,
                    "block_reason": "verified_organization_trust_required",
                },
            }),
        );
    }

    #[tokio::test]
    async fn management_trust_reports_live_relay_observation_without_enabling_registration() {
        let store = Arc::new(MemoryTrust::default());
        let link = LinkConfig::new(RELAY, "", "private identity", "test")
            .unwrap()
            .with_store(store.clone());
        let router = trust_router(link, Some(Auth::new("secret".into())), None);
        let request = || {
            axum::http::Request::builder()
                .uri(format!(
                    "{MANAGEMENT_TRUST_PATH}?registration_allowed=true&pin=forged"
                ))
                .header(AUTHORIZATION, BASIC)
        };

        store.save("other-relay.example:4433", [1; 32]);
        assert_status(
            body(send(&router, request()).await).await,
            "trust_on_first_use",
            "not_observed",
        );
        assert_eq!(store.load(RELAY), None);
        store.save(RELAY, [2; 32]);
        assert_status(
            body(send(&router, request()).await).await,
            "trust_on_first_use",
            "previously_stored",
        );
    }

    #[tokio::test]
    async fn remembering_relay_keeps_organization_certificate_and_registration_status() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let cases = [
            (
                enrollment::tests::signed_trust(u64::MAX),
                "verified",
                true,
                "registration_unavailable",
                None,
            ),
            (
                enrollment::tests::signed_trust(100),
                "expired",
                false,
                "verified_organization_trust_required",
                None,
            ),
            (
                enrollment::tests::revoked_trust(now),
                "invalid",
                false,
                "verified_organization_trust_required",
                Some("admin_key_revoked"),
            ),
        ];

        for (trust, certificate_status, verified, block_reason, revocation_reason) in cases {
            let store = Arc::new(MemoryTrust::default());
            let link = LinkConfig::new(RELAY, "", "private identity", "test")
                .unwrap()
                .with_store(store.clone());
            let router = trust_router(link, Some(Auth::new("secret".into())), Some(trust));
            store.save("other-relay.example:4433", [1; 32]);

            for relay_status in ["not_observed", "previously_stored"] {
                let request = axum::http::Request::builder()
                    .uri(MANAGEMENT_TRUST_PATH)
                    .header(AUTHORIZATION, BASIC);
                let response = send(&router, request).await;
                assert_eq!(
                    response
                        .headers()
                        .get("rete-admin-revocation-reason")
                        .map(|value| value.to_str().unwrap()),
                    revocation_reason,
                    "{certificate_status}, {relay_status}",
                );
                assert_eq!(
                    body(response).await,
                    json!({
                        "relay_pin": { "source": "trust_on_first_use", "status": relay_status },
                        "organization_registration": {
                            "pin": { "status": "configured", "verified": false },
                            "certificate": { "status": certificate_status, "verified": verified },
                            "registration_allowed": false,
                            "auto_registration_allowed": false,
                            "block_reason": block_reason,
                        },
                    }),
                    "{certificate_status}, {relay_status}",
                );

                if relay_status == "not_observed" {
                    store.save(RELAY, [2; 32]);
                }
            }
        }
    }
}
