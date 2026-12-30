use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use tokio::net::TcpListener;

use super::{Fixture, Mode, routes, tls};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires installed Google Chrome and Python Playwright"]
async fn private_viewer_chrome_https_wss() {
    run_chrome(false).await;
}

#[cfg(feature = "organization-session-preview")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires installed Google Chrome and Python Playwright"]
async fn private_viewer_organization_chrome_https_wss() {
    run_chrome(true).await;
}

async fn run_chrome(_organization: bool) {
    let tls = tls::generate().unwrap();
    let mut origins = std::collections::BTreeMap::new();
    let mut servers = tokio::task::JoinSet::new();
    for (name, mode) in [
        ("direct", Mode::Direct),
        ("serve", Mode::Serve),
        ("public", Mode::Public),
        ("unknown", Mode::Unknown),
        ("non_loopback", Mode::NonLoopback),
        ("no_operator", Mode::NoOperator),
        ("no_password", Mode::NoPassword),
        ("no_consent", Mode::NoConsent),
    ] {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let bound = listener.local_addr().unwrap();
        let origin = format!("https://{bound}");
        // Model a non-loopback backend in evidence without binding to one.
        let backend = if matches!(mode, Mode::NonLoopback) {
            std::net::SocketAddr::from(([192, 0, 2, 1], bound.port()))
        } else {
            bound
        };
        origins.insert(name, origin.clone());
        let router = routes::router(Fixture {
            mode,
            origin,
            backend,
            credential: tls.credential.clone(),
        });
        servers.spawn(crate::http::serve(
            listener,
            router,
            tls.acceptor.clone(),
            std::future::pending(),
        ));
    }

    #[allow(unused_mut)]
    let mut organization = Vec::<serde_json::Value>::new();
    #[cfg(feature = "organization-session-preview")]
    if _organization {
        for (name, mode, action) in [("direct", Mode::Direct), ("serve", Mode::Serve)]
            .into_iter()
            .flat_map(|(name, mode)| {
                ["logout", "disabled", "offboarding"].map(|action| (name, mode, action))
            })
        {
            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let bound = listener.local_addr().unwrap();
            let (router, peers) = super::organization::router(bound, mode, action);
            organization.push(serde_json::json!({
                "origin": format!("https://{bound}"),
                "peers": peers,
                "mode": name, "action": action,
            }));
            servers.spawn(crate::http::serve(
                listener, router, tls.acceptor.clone(), std::future::pending(),
            ));
        }
    }
    let input = serde_json::json!({
        "organization": organization,
        "require_organization": _organization,
        "origins": origins,
        "cert": tls.cert,
        "spki": tls.spki,
        "credential": tls.credential,
    });
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/private_viewer_chrome.py");
    let python = std::env::var_os("RETE_CHROME_PYTHON").unwrap_or_else(|| "python3".into());
    let mut child = Command::new(python)
        .arg("-B")
        .arg(script)
        .stdin(Stdio::piped())
        .spawn()
        .expect("start Chrome fixture driver");
    let sent = child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes());
    let deadline = Instant::now() + Duration::from_secs(120);
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if sent.is_ok() && Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    servers.shutdown().await;
    assert!(sent.is_ok(), "send fixture configuration");
    assert!(
        result.is_some_and(|status| status.success()),
        "Chrome fixture failed or timed out"
    );
}
