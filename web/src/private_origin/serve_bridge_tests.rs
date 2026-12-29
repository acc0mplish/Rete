use std::time::Instant;

use tokio::net::UnixStream;

use crate::identity::serve_bridge::{ServeAuthority, ServeController, assert_eof, assert_frame};

use super::{
    PrivateOrigin, Selection, ServePolicy,
    entry_tests::request,
    identity::HandoffEntry,
    tests::{HOST, ORIGIN, fixture},
};

#[tokio::test(flavor = "current_thread")]
async fn socket_handoff_binds_target_and_same_name_tab_revision() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let mut authority = ServeAuthority::synthetic();
    let operator = ServeController::new("org", "issuer", "operator", "device");
    let replacement = ServeController::new("org", "issuer", "replacement", "device");
    authority.approve(&operator);
    authority.approve(&replacement);
    let login = authority.login(&operator).unwrap();
    let tab = authority.open_tab("tab-1", &login).unwrap();
    let entry = HandoffEntry {
        evidence,
        tab: &tab,
        host_approved_tab: Some(&tab),
        redirect_origin: ORIGIN,
    };
    let request = request(HOST, ORIGIN);
    let now = Instant::now();
    let handoff = policy.issue_handoff(&mut authority, entry, &request, now).unwrap();

    let selection = Selection { target: "host-2", ..policy.local_selection };
    let wrong_target = ServePolicy { local_selection: selection, ..policy };
    let wrong_entry = HandoffEntry {
        evidence: super::EntryEvidence {
            host_approved_selection: Some(selection),
            ..evidence
        },
        ..entry
    };
    let (stream, mut peer) = UnixStream::pair().unwrap();
    assert_eq!(
        wrong_target.redeem_socket(&mut authority, &handoff, wrong_entry, &request, now, stream),
        None
    );
    assert_eof(&mut peer).await;
    assert_eq!(authority.counts(), (1, 0));

    let (stream, mut live_peer) = UnixStream::pair().unwrap();
    assert_eq!(
        policy.redeem_socket(&mut authority, &handoff, entry, &request, now, stream),
        Some(())
    );
    authority.queue_socket_data(&handoff.grant, b"original").unwrap();
    assert_frame(&mut live_peer, b"original").await;
    let pending = policy.issue_handoff(&mut authority, entry, &request, now).unwrap();

    let replacement_login = authority.login(&replacement).unwrap();
    let replacement_tab = authority.open_tab("tab-1", &replacement_login).unwrap();
    let stale_approval = HandoffEntry { tab: &replacement_tab, ..entry };
    assert!(policy.issue_handoff(&mut authority, stale_approval, &request, now).is_none());
    let current = HandoffEntry { host_approved_tab: Some(&replacement_tab), ..stale_approval };
    assert_eof(&mut live_peer).await;
    assert_eq!(authority.counts(), (0, 0));
    for denied in [entry, current] {
        let (stream, mut peer) = UnixStream::pair().unwrap();
        assert_eq!(
            policy.redeem_socket(&mut authority, &pending, denied, &request, now, stream),
            None
        );
        assert_eof(&mut peer).await;
    }

    let fresh = policy.issue_handoff(&mut authority, current, &request, now).unwrap();
    let (stream, mut peer) = UnixStream::pair().unwrap();
    assert_eq!(
        policy.redeem_socket(&mut authority, &fresh, current, &request, now, stream),
        Some(())
    );
    authority.queue_socket_data(&fresh.grant, b"replacement").unwrap();
    assert_frame(&mut peer, b"replacement").await;
}
