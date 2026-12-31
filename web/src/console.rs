//! 浏览器控制台的 WebSocket（`/ws`）。每个连接就是一个控制台（一个浏览器标签页），
//! 有自己的控制端服务和到中转服务器的连接，标签页关掉时它的会话全部断开。
//!
//! 协议和桌面版一样，见 `rete_link::console`；这里只管接受连接（检查 Origin）、把 axum 的 WebSocket 接上去。
//! 剪贴板由浏览器自己同步（`rete_link::controller::Frontend::Browser`）。

use std::net::SocketAddr;
use std::sync::Arc;

use rete_link::console::{self, MAX_MESSAGE, Setup, WsMessage};
use rete_module::decision::EntitlementState;
use rete_module::entitlement::{AbsentReason, resolve_theme_fallback};
use rete_module::reason::ReasonCode;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Extension, OriginalUri, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt, future};
use serde_json::json;
use tracing::{info, warn};

use crate::branding::Branding;
use crate::http::{App, Conn};

mod origin;
#[cfg(test)]
mod origin_tests;

pub async fn upgrade(
    ws: WebSocketUpgrade,
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Extension(conn): Extension<Conn>,
    headers: HeaderMap,
    accounts: Option<Extension<Arc<crate::org_accounts::Accounts>>>,
    OriginalUri(uri): OriginalUri,
) -> Response {
    if !origin::permits(&headers, conn.tls, peer.ip()) {
        warn!(%peer, "rejected WebSocket Origin or Host");
        return StatusCode::FORBIDDEN.into_response();
    }
    let viewer = match accounts {
        Some(Extension(accounts)) => match accounts.viewer(&headers, uri.query()) {
            Some(viewer) => Some(viewer),
            None => return StatusCode::UNAUTHORIZED.into_response(),
        },
        None => None,
    };
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| run(socket, app, peer, viewer))
}

async fn run(
    socket: WebSocket,
    app: Arc<App>,
    peer: SocketAddr,
    viewer: Option<crate::org_accounts::Viewer>,
) {
    info!(%peer, "console opened");
    let socket = socket
        .with(|m| future::ready(Ok::<_, axum::Error>(to_axum(m))))
        .map(|m| m.map(from_axum));
    let identity = match &viewer {
        Some(viewer) => viewer.identity.clone(),
        None => app.identity.clone(),
    };
    let setup = Setup {
        link: app.link.clone(),
        identity,
        // 界面语言由浏览器自己决定
        info: app_info_json(
            env!("CARGO_PKG_VERSION"),
            &app.branding,
            &app.link.server,
            app.link.pinned(),
            &app.link.name,
        ),
        report: None,
        clipboard: None,
        session: None,
        video: None,
        local_decode: None,
    };
    let serve = console::serve(socket, setup);
    let outcome = match viewer {
        None => serve.await,
        Some(mut viewer) => {
            if *viewer.revoked.borrow() {
                info!(%peer, "console closed: organization session ended");
                return;
            }
            tokio::pin!(serve);
            let stop = async {
                loop {
                    tokio::select! {
                        changed = viewer.revoked.changed() => {
                            if changed.is_err() || *viewer.revoked.borrow() {
                                return;
                            }
                        }
                        _ = tokio::time::sleep_until(viewer.expires) => return,
                    }
                }
            };
            tokio::pin!(stop);
            tokio::select! {
                biased;
                outcome = &mut serve => outcome,
                _ = &mut stop => {
                    info!(%peer, "console closed: organization session ended");
                    return;
                }
            }
        }
    };
    match outcome {
        Ok(()) => info!(%peer, "console closed"),
        Err(e) => info!(%peer, "console closed: {e:#}"),
    }
}

fn app_info_json(
    version: &str,
    branding: &Branding,
    server: &str,
    pinned: bool,
    hostname: &str,
) -> serde_json::Value {
    let base = branding.app_info(version);
    json!({
        "version": base.version,
        "productName": base.product_name,
        "manufacturer": base.manufacturer,
        "mitCopyright": base.mit_copyright,
        "mitLicenseNotice": base.mit_license_notice,
        "bundleId": base.bundle_id,
        "applicationId": base.application_id,
        "dataPath": base.data_path,
        "serviceIdentifier": base.service_identifier,
        "virtualDeviceIdentifier": base.virtual_device_identifier,
        "brandId": base.brand_id,
        "defaultServer": base.default_server,
        "brandTheme": null,
        "updateChannel": branding.update_channel(),
        "updateAssetName": branding.update_asset_name(),
        "updateSigningKeyId": branding.update_signing_key_id(),
        "entitlement": entitlement_json(branding.is_white_label()),
        "server": server,
        "pinned": pinned,
        "hostname": hostname,
    })
}

/// Web-console entitlement status.
///
/// White-label builds have no runtime token check (decision P2) and report the
/// build-licence `valid`/`branding` status. Base web consoles have no local
/// token check wired yet, so the default theme applies with
/// `entitlement_required`; nothing is cut in either case.
fn entitlement_json(white_label: bool) -> serde_json::Value {
    if white_label {
        let fallback = resolve_theme_fallback(EntitlementState::Valid);
        return json!({
            "state": "valid",
            "theme": "branding",
            "fallbackReason": serde_json::Value::Null,
            "absentReason": serde_json::Value::Null,
            "defaultTheme": fallback.effect.default_theme,
            "cutsSession": fallback.effect.cuts_session,
            "cutsConnection": fallback.effect.cuts_connection,
            "cutsOtherModules": fallback.effect.cuts_other_modules,
        });
    }
    let fallback = resolve_theme_fallback(EntitlementState::Absent);
    json!({
        "state": "absent",
        "theme": "default",
        "fallbackReason": fallback.reason.map(ReasonCode::name),
        "absentReason": AbsentReason::NoToken.as_str(),
        "defaultTheme": fallback.effect.default_theme,
        "cutsSession": fallback.effect.cuts_session,
        "cutsConnection": fallback.effect.cuts_connection,
        "cutsOtherModules": fallback.effect.cuts_other_modules,
    })
}

fn from_axum(m: Message) -> WsMessage {
    match m {
        Message::Text(t) => WsMessage::Text(t.as_str().to_owned()),
        Message::Binary(b) => WsMessage::Binary(b),
        Message::Ping(_) | Message::Pong(_) => WsMessage::Ping,
        Message::Close(_) => WsMessage::Close,
    }
}

fn to_axum(m: WsMessage) -> Message {
    match m {
        WsMessage::Text(t) => Message::Text(t.into()),
        WsMessage::Binary(b) => Message::Binary(b),
        WsMessage::Ping => Message::Ping(Default::default()),
        WsMessage::Close => Message::Close(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_conversion() {
        for m in [
            WsMessage::Text("{}".into()),
            WsMessage::Binary(vec![1, 2].into()),
            WsMessage::Ping,
            WsMessage::Close,
        ] {
            assert_eq!(from_axum(to_axum(m.clone())), m);
        }
        assert_eq!(
            from_axum(Message::Pong(Default::default())),
            WsMessage::Ping
        );
    }

    const D1_BASE: &str = r##"{
        "schema_version": 1,
        "product_name": "Rete",
        "bundle_id": "app.rete.client",
        "application_id": "app.rete.android",
        "data_path": "rete",
        "service_identifier": "Rete",
        "virtual_device_identifier": "rete-virtual-display",
        "default_server": "127.0.0.1:7383",
        "update_channel_prefix": "stable",
        "update_asset_name": "Rete_{version}_{profile}_{target}"
    }"##;

    #[test]
    fn app_info_json_includes_attribution_and_identifiers() {
        let branding = Branding::parse_base_json(D1_BASE).unwrap();
        let info = app_info_json("0.5.7", &branding, "relay.example:4433", true, "web");
        assert_eq!(info["version"], "0.5.7");
        assert_eq!(info["productName"], "Rete");
        assert_eq!(info["manufacturer"], "sqlpxc");
        assert_eq!(info["mitCopyright"], "Copyright (c) 2026 sqlpxc");
        assert!(
            info["mitLicenseNotice"]
                .as_str()
                .unwrap()
                .contains("Permission is hereby granted")
        );
        assert_eq!(info["bundleId"], "app.rete.client");
        assert_eq!(info["applicationId"], "app.rete.android");
        assert_eq!(info["dataPath"], "rete");
        assert_eq!(info["serviceIdentifier"], "Rete");
        assert_eq!(info["virtualDeviceIdentifier"], "rete-virtual-display");
        assert!(info["brandId"].is_null());
        assert_eq!(info["defaultServer"], "127.0.0.1:7383");
        assert_eq!(info["updateChannel"], "stable");
        assert_eq!(info["updateAssetName"], "Rete_{version}_{profile}_{target}");
        assert!(info["updateSigningKeyId"].is_null());
        assert!(info["brandTheme"].is_null());
        assert_eq!(info["entitlement"]["state"], "absent");
        assert_eq!(info["entitlement"]["theme"], "default");
        assert_eq!(
            info["entitlement"]["fallbackReason"],
            "entitlement_required"
        );
        assert_eq!(info["entitlement"]["absentReason"], "no_token");
        assert_eq!(info["entitlement"]["defaultTheme"], true);
        assert_eq!(info["entitlement"]["cutsSession"], false);
        assert_eq!(info["entitlement"]["cutsConnection"], false);
        assert_eq!(info["entitlement"]["cutsOtherModules"], false);
        // Existing consumers keep their fields.
        assert_eq!(info["server"], "relay.example:4433");
        assert_eq!(info["pinned"], true);
        assert_eq!(info["hostname"], "web");
    }

    #[test]
    fn app_info_json_uses_white_label_plan_identity() {
        let plan = r##"{
            "brandId": "acme",
            "profile": "web-console",
            "displayName": "Acme Remote",
            "bundleId": "com.acme.remote",
            "applicationId": "com.acme.remote.android",
            "dataPath": "acme_remote",
            "serviceIdentifier": "Acme_Remote_Service",
            "virtualDeviceIdentifier": "acme_remote_display",
            "updateChannel": "stable-acme-web-console",
            "updateAssetName": "Acme_Remote_{version}_{profile}_{brand}_{target}",
            "updateSigningKeyId": "1234567890abcdef1234567890abcdef",
            "defaultServer": "relay.acme.example:4433"
        }"##;
        let branding = Branding::parse_json(plan).unwrap();
        let info = app_info_json(
            "0.5.7",
            &branding,
            "relay.acme.example:4433",
            false,
            "Acme Remote Web",
        );
        assert_eq!(info["productName"], "Acme Remote");
        assert_eq!(info["bundleId"], "com.acme.remote");
        assert_eq!(info["applicationId"], "com.acme.remote.android");
        assert_eq!(info["brandId"], "acme");
        assert_eq!(info["defaultServer"], "relay.acme.example:4433");
        assert_eq!(info["updateChannel"], "stable-acme-web-console");
        assert_eq!(
            info["updateAssetName"],
            "Acme_Remote_{version}_{profile}_{brand}_{target}"
        );
        assert_eq!(
            info["updateSigningKeyId"],
            "1234567890abcdef1234567890abcdef"
        );
        assert_eq!(info["manufacturer"], "sqlpxc");
        assert_eq!(info["hostname"], "Acme Remote Web");
        assert!(info["brandTheme"].is_null());
        // White-label web console build licence (P2): valid branding, no cuts.
        assert_eq!(info["entitlement"]["state"], "valid");
        assert_eq!(info["entitlement"]["theme"], "branding");
        assert!(info["entitlement"]["fallbackReason"].is_null());
        assert!(info["entitlement"]["absentReason"].is_null());
        assert_eq!(info["entitlement"]["defaultTheme"], false);
        assert_eq!(info["entitlement"]["cutsSession"], false);
        assert_eq!(info["entitlement"]["cutsConnection"], false);
        assert_eq!(info["entitlement"]["cutsOtherModules"], false);
    }
}
