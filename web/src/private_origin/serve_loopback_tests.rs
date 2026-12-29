use axum::http::header;

use crate::identity::serve_bridge::{ServeController, assert_eof, assert_frame};

use super::*;
use crate::private_origin::serve::{
    Ingress, Selection,
    tests::{HOST, ORIGIN, fixture},
};

fn request(path: &str, origin: Option<&str>) -> Request<()> {
    let mut builder = Request::builder().uri(path).header(header::HOST, HOST);
    if path == "/ws" {
        builder = builder
            .header(header::CONNECTION, "upgrade")
            .header(header::UPGRADE, "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
    }
    if let Some(origin) = origin {
        builder = builder.header(header::ORIGIN, origin);
    }
    builder.body(()).unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn private_serve_handoff_and_role_revocation() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (first_policy, first_evidence) = fixture(&origin);
    let second_selection = Selection { tab: "tab-2", target: "host-2" };
    let second_policy = ServePolicy { local_selection: second_selection, ..first_policy };
    let second_evidence = EntryEvidence {
        host_approved_selection: Some(second_selection),
        ..first_evidence
    };
    let first_ingress = Loopback::new(first_policy);
    let second_ingress = Loopback::new(second_policy);

    let mut authority = ServeAuthority::synthetic();
    let first = ServeController::new("org", "issuer", "first-operator", "device");
    let second = ServeController::new("org", "issuer", "second-operator", "device");
    for operator in [&first, &second] {
        assert!(authority.login(operator).is_none());
        authority.approve(operator);
    }
    let first_login = authority.login(&first).unwrap();
    let second_login = authority.login(&second).unwrap();
    let first_tab = authority.open_tab("tab-1", &first_login).unwrap();
    let second_tab = authority.open_tab("tab-2", &second_login).unwrap();
    let first_entry = HandoffEntry {
        evidence: first_evidence,
        tab: &first_tab,
        host_approved_tab: Some(&first_tab),
        redirect_origin: ORIGIN,
    };
    let second_entry = HandoffEntry {
        evidence: second_evidence,
        tab: &second_tab,
        host_approved_tab: Some(&second_tab),
        redirect_origin: ORIGIN,
    };
    let now = Instant::now();
    let websocket = request("/ws", Some(ORIGIN));

    let live = first_ingress.issue(&mut authority, first_entry, &websocket, now).await.unwrap();
    let ordinary = request("/", None);
    assert!(first_ingress.admit(first_evidence, &ordinary).await);
    assert!(
        first_ingress.issue(&mut authority, first_entry, &ordinary, now).await.is_none()
    );
    for denied in [
        ordinary,
        request("/", Some(ORIGIN)),
        request("/ws", None),
        request("/ws", Some("https://other.example")),
        request("/ws", Some("http://console.example:8443")),
    ] {
        let (opened, mut peer) = first_ingress.connect(
            &mut authority, &live, first_entry, &denied, now,
        ).await;
        assert_eq!(opened, None);
        assert_eof(&mut peer).await;
    }
    for evidence in [
        EntryEvidence { ingress: Ingress::PublicFunnel, ..first_evidence },
        EntryEvidence { peer: "192.0.2.10:49152".parse().unwrap(), ..first_evidence },
        EntryEvidence { backend: "192.0.2.10:8443".parse().unwrap(), ..first_evidence },
        EntryEvidence { host_approved_selection: None, ..first_evidence },
    ] {
        let denied = HandoffEntry { evidence, ..first_entry };
        assert!(first_ingress.issue(&mut authority, denied, &websocket, now).await.is_none());
        let (opened, mut peer) = first_ingress.connect(
            &mut authority, &live, denied, &websocket, now,
        ).await;
        assert_eq!(opened, None);
        assert_eof(&mut peer).await;
    }
    let nonloopback = EntryEvidence {
        backend: "192.0.2.10:8443".parse().unwrap(),
        ..first_evidence
    };
    let configured_nonloopback = Loopback::new(ServePolicy {
        backend: nonloopback.backend,
        origin: &origin,
        local_selection: first_evidence.host_approved_selection.unwrap(),
    });
    assert!(!configured_nonloopback.admit(nonloopback, &websocket).await);
    let (opened, mut peer) = second_ingress.connect(
        &mut authority, &live, second_entry, &websocket, now,
    ).await;
    assert_eq!(opened, None);
    assert_eof(&mut peer).await;
    assert_eq!(authority.counts(), (1, 0));

    let (opened, mut first_peer) = first_ingress.connect(
        &mut authority, &live, first_entry, &websocket, now,
    ).await;
    assert_eq!(opened, Some(()));
    let (opened, mut replay_peer) = first_ingress.connect(
        &mut authority, &live, first_entry, &websocket, now,
    ).await;
    assert_eq!(opened, None);
    assert_eof(&mut replay_peer).await;

    let pending = first_ingress.issue(&mut authority, first_entry, &websocket, now).await.unwrap();
    let unaffected = second_ingress.issue(&mut authority, second_entry, &websocket, now).await.unwrap();
    let (opened, mut second_peer) = second_ingress.connect(
        &mut authority, &unaffected, second_entry, &websocket, now,
    ).await;
    assert_eq!(opened, Some(()));
    assert_eq!(authority.counts(), (1, 2));

    authority.queue_socket_data(&live.grant, b"first").unwrap();
    assert_frame(&mut first_peer, b"first").await;
    authority.queue_socket_data(&unaffected.grant, b"second").unwrap();
    assert_frame(&mut second_peer, b"second").await;

    // No yield between queuing and revocation on the current-thread runtime.
    authority.queue_socket_data(&live.grant, b"discard").unwrap();
    authority.revoke_role(&first);
    assert_eq!(authority.counts(), (0, 1));
    assert_eq!(authority.queue_socket_data(&live.grant, b"stale"), None);
    assert_eof(&mut first_peer).await;
    assert!(authority.login(&first).is_none());
    assert!(first_ingress.issue(&mut authority, first_entry, &websocket, now).await.is_none());
    let (opened, mut pending_peer) = first_ingress.connect(
        &mut authority, &pending, first_entry, &websocket, now,
    ).await;
    assert_eq!(opened, None);
    assert_eof(&mut pending_peer).await;

    authority.queue_socket_data(&unaffected.grant, b"still live").unwrap();
    assert_frame(&mut second_peer, b"still live").await;
    assert_eq!(authority.counts(), (0, 1));
}
