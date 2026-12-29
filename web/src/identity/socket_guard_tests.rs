use std::time::Instant;

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::timeout,
};

use super::{
    organization::OrganizationAuthority,
    organization_tests::controller,
    socket_fixture::{DEADLINE, TARGET, View, assert_eof, assert_rejected},
};

enum Invalidation {
    Role,
    Rollover,
    Logout,
}

async fn invalidation(action: Invalidation) {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let owner = controller("org", "issuer", "owner", "device");
    let same_actor = controller("org", "issuer", "owner", "second-device");
    let other = controller("org", "issuer", "other", "device");
    let other_org = controller("other-org", "issuer", "owner", "device");
    for controller in [&owner, &same_actor, &other, &other_org] {
        authority.register_controller(controller.clone());
    }
    let now = Instant::now();
    let mut views = Vec::new();
    for (name, controller) in [
        ("left", &owner),
        ("right", &owner),
        ("other-device", &same_actor),
        ("other-actor", &other),
        ("other-org", &other_org),
    ] {
        let tab = authority.open_tab(name, controller).unwrap();
        let mut view = View::open(&mut authority, tab, now);
        view.assert_open(&authority).await;
        views.push(view);
    }
    let (mut personal, mut personal_peer) = UnixStream::pair().unwrap();

    let affected = if matches!(action, Invalidation::Role) {
        3
    } else {
        2
    };
    // The current-thread runtime cannot drain these queued frames before invalidation.
    for view in &views[..affected] {
        view.queue_pending(&authority);
    }
    match action {
        Invalidation::Role => authority.revoke_role(&owner.actor),
        Invalidation::Rollover => {
            authority.begin_login(&owner).unwrap();
        }
        Invalidation::Logout => authority.logout(&views[0].tab),
    }

    assert_eq!(authority.counts(), (5 - affected, 5 - affected));
    for view in &mut views[..affected] {
        view.assert_revoked(&mut authority, now).await;
    }
    for view in &mut views[affected..] {
        view.assert_open(&authority).await;
    }
    timeout(DEADLINE, async {
        personal.write_all(b"p").await.unwrap();
        assert_eq!(personal_peer.read_u8().await.unwrap(), b'p');
    })
    .await
    .expect("personal connection stalled");

    authority.register_controller(owner.clone());
    let fresh = authority.open_tab("left", &owner).unwrap();
    for grant in [&views[0].pending, &views[0].live] {
        assert_rejected(&mut authority, grant, &fresh, TARGET, now).await;
    }
    let mut replacement = View::open(&mut authority, fresh, now);
    replacement.assert_open(&authority).await;
}

#[tokio::test(flavor = "current_thread")]
async fn role_revocation_closes_actor_sockets_and_discards_pending_data() {
    invalidation(Invalidation::Role).await;
}

#[tokio::test(flavor = "current_thread")]
async fn login_rollover_closes_old_epoch_sockets_and_discards_pending_data() {
    invalidation(Invalidation::Rollover).await;
}

#[tokio::test(flavor = "current_thread")]
async fn logout_closes_epoch_sockets_and_discards_pending_data() {
    invalidation(Invalidation::Logout).await;
}

#[tokio::test(flavor = "current_thread")]
async fn wrong_tab_or_target_does_not_consume_handoff_and_replay_is_rejected() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let owner = controller("org", "issuer", "owner", "device");
    authority.register_controller(owner.clone());
    let first = authority.open_tab("first", &owner).unwrap();
    let sibling = authority.open_tab("sibling", &owner).unwrap();
    let now = Instant::now();
    let mut view = View::open(&mut authority, first, now);
    assert_rejected(&mut authority, &view.pending, &sibling, TARGET, now).await;
    assert_rejected(&mut authority, &view.pending, &view.tab, "wrong", now).await;
    assert_eq!(authority.counts(), (1, 1));

    let (stream, mut peer) = UnixStream::pair().unwrap();
    authority
        .redeem_socket(&view.pending, &view.tab, TARGET, now, stream)
        .unwrap();
    authority.queue_socket_data(&view.pending, b"+").unwrap();
    assert_eq!(
        timeout(DEADLINE, peer.read_u8()).await.unwrap().unwrap(),
        b'+'
    );
    assert_rejected(&mut authority, &view.pending, &view.tab, TARGET, now).await;
    view.assert_open(&authority).await;
}

#[tokio::test(flavor = "current_thread")]
async fn unexpected_peer_eof_closes_writer_and_reaps_only_disconnected_session() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let owner = controller("org", "issuer", "owner", "device");
    authority.register_controller(owner.clone());
    let first = authority.open_tab("first", &owner).unwrap();
    let sibling = authority.open_tab("sibling", &owner).unwrap();
    let now = Instant::now();
    let mut disconnected = View::open(&mut authority, first, now);
    let mut survivor = View::open(&mut authority, sibling, now);
    disconnected.assert_open(&authority).await;
    timeout(DEADLINE, disconnected.peer.shutdown())
        .await
        .unwrap()
        .unwrap();
    assert_eof(&mut disconnected.peer).await;

    authority.cleanup(now);
    assert_eq!(authority.counts(), (2, 1));
    assert_rejected(
        &mut authority,
        &disconnected.live,
        &disconnected.tab,
        TARGET,
        now,
    )
    .await;
    survivor.assert_open(&authority).await;
    assert!(authority.identity(&disconnected.tab).is_some());
}
