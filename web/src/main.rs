//! Rete 网页控制台：控制端跑在服务器 / 容器里，在浏览器里使用。
//!
//! 浏览器打开这个服务的端口就是控制台（与桌面版同一套界面，见 `client/src`）。每个浏览器标签页
//! 通过 WebSocket 连到这里，各自有一个独立的控制端（见 [`console`]）：它用 QUIC 连接中转服务器，
//! 把画面原样转给浏览器，由浏览器用 WebCodecs 解码。
//!
//! 环境变量：
//! * `RETE_SERVER`          Relay address `host:port`, default `127.0.0.1:7383`
//! * `RETE_SERVER_FP`       中转服务器的证书指纹（服务器日志里打印的那个）；不设置则第一次连上时记下服务器的指纹，
//!   之后只认它（见 [`trust`]）
//! * `RETE_SERVER_TRUST`    没有设置 `RETE_SERVER_FP` 时，记下的指纹存在这个文件里。默认放在 `RETE_WEB_CERT`
//!   所在的目录（`server-trust.txt`）；都没有设置时只记在内存里，重启后重新记
//! * `RETE_WEB_IDENTITY`    网页控制台的端到端加密身份存在这个文件里（见 [`identity`]）。默认放在 `RETE_WEB_CERT`
//!   所在的目录（`controller-key.txt`）；都没有设置时只记在内存里，重启后配对过的电脑要重新配对
//! * `RETE_NAME`            被控端托盘里显示的控制端名称，默认 `Rete Web`
//! * `RETE_WHITE_LABEL_PLAN`  path to a white-label build plan JSON emitted by
//!   `rete-white-label-build`; unset keeps the base identity and defaults
//! * `RETE_WEB_LISTEN`      监听地址（TCP），默认 `0.0.0.0:8080`。同一个端口同时支持 HTTP 和 HTTPS
//! * `RETE_WEB_ORG_TRUST` 운영자가 마운트한 조직 공개 신뢰 정보 JSON(최대 4 KiB).
//!   `org_id`, `public_key`, 선택 필드 `admin_certificate`, `admin_revocation_list`는
//!   표준 패딩 Base64를 사용한다. 인증서와 서명된 폐기 목록은 정규 CBOR다.
//!   시작 시 파일을 읽고 상태 조회마다 폐기 목록의 유효성을 확인한다.
//!   폐기 관련 차단 사유는 `Rete-Admin-Revocation-Reason` 응답 헤더에 표시한다.
//! * `RETE_WEB_PASSWORD`    访问密码（浏览器弹出登录框，用户名随意）；不设置则不需要密码
//! * `RETE_WEB_PRIVATE_ORIGIN` Restrict the console and WebSocket to one canonical HTTPS origin
//!   (for example, `https://console.example.com:8443`). Requires `RETE_WEB_PASSWORD` and direct TLS.
//! * `RETE_WEB_CERT` / `RETE_WEB_KEY`
//!   HTTPS 证书和私钥（PEM）。文件不存在时生成一张自签名证书写到这里；不设置则每次启动临时生成
//! * `RETE_WEB_CERT_NAMES`  自动生成证书时写入的域名 / IP，逗号分隔，默认 `localhost`
//! * `RETE_WEB_ROOT`        控制台网页所在的目录（`client/` 里 `npm run build` 的输出），默认 `../client/dist`
//!   （在 `web/` 里 `cargo run` 时正好是它；Docker 镜像里另有设置）
//! * `RUST_LOG`                日志级别，默认 `info`

mod auth;
mod branding;
mod console;
mod enrollment;
mod http;
mod identity;
mod org_accounts;
mod private_origin;
mod tls;
mod trust;
mod trust_paths;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail, ensure};
use rete_link::LinkConfig;
use tracing::{info, warn};

fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|v| !v.trim().is_empty())
}

fn env(key: &str) -> Option<String> {
    non_blank(std::env::var(key).ok())
}

fn env_or(key: &str, default: &str) -> String {
    env(key).unwrap_or_else(|| default.to_string())
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,quinn=warn,quinn_proto=warn".into()),
        )
        .init();

    let private_origin = std::env::var_os("RETE_WEB_PRIVATE_ORIGIN")
        .map(|raw| {
            let raw = raw
                .to_str()
                .context("RETE_WEB_PRIVATE_ORIGIN must be UTF-8")?;
            private_origin::PrivateOrigin::parse(raw).context("invalid RETE_WEB_PRIVATE_ORIGIN")
        })
        .transpose()?;
    let password = env("RETE_WEB_PASSWORD");
    ensure!(
        private_origin.is_none() || password.is_some(),
        "RETE_WEB_PRIVATE_ORIGIN requires a non-empty RETE_WEB_PASSWORD"
    );
    let org_accounts = crate::org_accounts::Accounts::load()?;
    ensure!(
        org_accounts.is_none() || private_origin.is_some(),
        "RETE_WEB_ORG_ACCOUNTS requires RETE_WEB_PRIVATE_ORIGIN"
    );

    let organization_trust_path = std::env::var_os("RETE_WEB_ORG_TRUST");
    let organization_trust = organization_trust_path
        .as_deref()
        .map(|path| enrollment::OrganizationTrust::load(Path::new(path)))
        .transpose()?;
    let branding = match env("RETE_WHITE_LABEL_PLAN") {
        Some(path) => Arc::new(
            branding::Branding::load(Path::new(&path))
                .map_err(anyhow::Error::msg)
                .with_context(|| format!("invalid RETE_WHITE_LABEL_PLAN: {path}"))?,
        ),
        None => Arc::new(branding::Branding::base()),
    };
    let server = env("RETE_SERVER")
        .unwrap_or_else(|| branding.default_server().unwrap_or_default().to_string());
    let fingerprint = env("RETE_SERVER_FP").unwrap_or_default();
    let name = env_or("RETE_NAME", &branding.console_name());
    let os = format!("{} (web console)", std::env::consts::OS);
    let mut link =
        LinkConfig::new(server.trim(), &fingerprint, name, os).context("invalid RETE_SERVER_FP")?;
    let paths = trust_paths::WritePaths::from_env(link.pinned());
    paths.check(organization_trust_path.as_deref().map(Path::new))?;
    let mut relay_trust_file = None;
    if !link.pinned() {
        match paths.relay_trust {
            Some(path) => {
                info!(
                    "RETE_SERVER_FP is not set: the relay server's certificate is remembered on the first connection ({}) and a different one is refused later",
                    path.display()
                );
                let store = Arc::new(trust::FileTrust::new(path));
                link = link.with_store(store.clone());
                relay_trust_file = Some(store);
            }
            None => warn!(
                "RETE_SERVER_FP is not set: the relay server's certificate is remembered on the first connection, but only until restart (set RETE_SERVER_TRUST to keep it, or RETE_SERVER_FP to pin it)"
            ),
        }
    }

    let listen: SocketAddr = env_or("RETE_WEB_LISTEN", "0.0.0.0:8080")
        .parse()
        .context("invalid RETE_WEB_LISTEN")?;
    let root = PathBuf::from(env_or("RETE_WEB_ROOT", "../client/dist"));
    ensure!(
        root.join("index.html").is_file(),
        "the console isn't built: {} has no index.html (run `npm run build` in client/, or set RETE_WEB_ROOT)",
        root.display()
    );

    let names: Vec<String> = env_or("RETE_WEB_CERT_NAMES", "localhost")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let tls = match (paths.cert.as_deref(), paths.key.as_deref()) {
        (Some(cert), Some(key)) => tls::load_or_generate(cert, key, &names)?,
        (None, None) => tls::generate(&names)?,
        _ => bail!("set both RETE_WEB_CERT and RETE_WEB_KEY, or neither"),
    };
    info!("HTTPS certificate SHA-256 fingerprint: {}", tls.fingerprint);

    if password.is_none() {
        info!(
            "RETE_WEB_PASSWORD is not set: anyone who can reach this port can use the console (a control code is still needed for each computer)"
        );
    }
    let app = Arc::new(http::App {
        link: Arc::new(link),
        relay_trust_file,
        organization_trust,
        auth: password.map(auth::Auth::new),
        identity: identity::load(paths.identity.as_deref()),
        branding,
    });
    let router = http::router_with_accounts(app.clone(), &root, org_accounts);
    let private_mode = private_origin.is_some();
    let router = match private_origin {
        Some(origin) => origin.protect(router),
        None => router,
    };
    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .with_context(|| format!("can't listen on {listen}"))?;
    if private_mode {
        info!(
            relay = %app.link.server,
            pinned = app.link.pinned(),
            "Rete web console listening on {listen} (private HTTPS origin required)"
        );
    } else {
        info!(
            relay = %app.link.server,
            pinned = app.link.pinned(),
            "Rete web console listening on {listen} (HTTP and HTTPS on the same port). Open http://localhost:{port} on this computer, or https://<this computer's address>:{port} from other computers",
            port = listen.port(),
        );
    }

    http::serve(listener, router, tls.acceptor, shutdown_signal()).await;
    info!("shutting down…");
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("signal");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = term.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_values_are_treated_as_unset() {
        assert_eq!(non_blank(Some("   ".to_owned())), None);
        assert_eq!(non_blank(Some("rete".to_owned())), Some("rete".to_owned()));
        assert_eq!(non_blank(None), None);
    }
}
