use super::*;
use crate::{
    identity::serve_bridge::ServeController,
    private_origin::{
        PrivateOrigin,
        serve::{
            Ingress, Selection,
            entry_tests::request,
            tests::{HOST, ORIGIN, fixture},
        },
    },
};

#[test]
fn one_time_grant_rejects_independent_binding_changes() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let mut authority = ServeAuthority::synthetic();
    let controller = ServeController::new("org", "issuer", "user", "device");
    authority.approve(&controller);
    let login = authority.login(&controller).unwrap();
    let tab = authority.open_tab("tab-1", &login).unwrap();
    let sibling = authority.open_tab("tab-2", &login).unwrap();
    let entry = HandoffEntry {
        evidence,
        tab: &tab,
        host_approved_tab: Some(&tab),
        redirect_origin: ORIGIN,
    };
    let req = request(HOST, ORIGIN);
    let now = Instant::now();
    let grant = policy
        .issue_handoff(&mut authority, entry, &req, now)
        .unwrap();

    let mut other_tabs = vec![sibling];
    for (org, user, device, name) in [
        ("org", "other-user", "device", "user-tab"),
        ("org", "user", "other-device", "device-tab"),
        ("other-org", "user", "device", "org-tab"),
    ] {
        let other = ServeController::new(org, "issuer", user, device);
        authority.approve(&other);
        let login = authority.login(&other).unwrap();
        other_tabs.push(authority.open_tab(name, &login).unwrap());
    }
    for other in &other_tabs {
        let other_policy = ServePolicy {
            local_selection: Selection {
                tab: other.name(),
                ..policy.local_selection
            },
            ..policy
        };
        let other_entry = HandoffEntry {
            evidence: super::super::EntryEvidence {
                host_approved_selection: Some(other_policy.local_selection),
                ..entry.evidence
            },
            tab: other,
            host_approved_tab: Some(other),
            ..entry
        };
        assert!(
            other_policy
                .issue_handoff(&mut authority, other_entry, &req, now)
                .is_some()
        );
        assert!(
            other_policy
                .redeem_handoff(&mut authority, &grant, other_entry, &req, now)
                .is_none(),
            "{}",
            other.name()
        );
    }

    let redirect = "https://other.example";
    let redirect_origin = PrivateOrigin::parse(redirect).unwrap();
    let (mut redirect_policy, _) = fixture(&redirect_origin);
    redirect_policy.backend = entry.evidence.backend;
    let redirected = HandoffEntry {
        evidence: super::super::EntryEvidence {
            ingress: Ingress::PrivateHttps { origin: redirect },
            ..entry.evidence
        },
        redirect_origin: redirect,
        ..entry
    };
    let redirect_req = request("other.example", redirect);
    assert!(
        redirect_policy
            .issue_handoff(&mut authority, redirected, &redirect_req, now)
            .is_some()
    );
    assert!(
        redirect_policy
            .redeem_handoff(&mut authority, &grant, redirected, &redirect_req, now)
            .is_none()
    );

    assert!(
        policy
            .redeem_handoff(&mut authority, &grant, entry, &req, now)
            .is_some()
    );
}

#[test]
fn relogin_and_role_revocation_close_live_channels_and_invalidate_grants() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let mut authority = ServeAuthority::synthetic();
    let controller = ServeController::new("org", "issuer", "user", "device");
    authority.approve(&controller);
    let req = request(HOST, ORIGIN);
    let now = Instant::now();

    for revoke in [false, true] {
        let current_login = authority.login(&controller).unwrap();
        let current = authority.open_tab("tab-1", &current_login).unwrap();
        let current_entry = HandoffEntry {
            tab: &current,
            host_approved_tab: Some(&current),
            evidence,
            redirect_origin: ORIGIN,
        };
        let pending = policy
            .issue_handoff(&mut authority, current_entry, &req, now)
            .unwrap();
        let live = policy
            .issue_handoff(&mut authority, current_entry, &req, now)
            .unwrap();
        let commands = policy
            .redeem_handoff(&mut authority, &live, current_entry, &req, now)
            .unwrap();
        commands.try_send(()).unwrap();
        assert_eq!(authority.receive(&live.grant), Some(()));
        commands.try_send(()).unwrap();

        let replacement = if revoke {
            authority.revoke_role(&controller);
            assert!(authority.login(&controller).is_none());
            None
        } else {
            Some(authority.login(&controller).unwrap())
        };
        assert!(authority.open_tab("stale-tab", &current_login).is_none());
        assert!(commands.is_closed());
        assert!(matches!(
            commands.try_send(()),
            Err(tokio::sync::mpsc::error::TrySendError::Closed(()))
        ));
        assert_eq!(authority.receive(&live.grant), None);
        assert!(
            policy
                .issue_handoff(&mut authority, current_entry, &req, now)
                .is_none()
        );
        assert!(
            policy
                .redeem_handoff(&mut authority, &pending, current_entry, &req, now)
                .is_none()
        );

        if let Some(login) = replacement {
            let next = authority.open_tab("tab-1", &login).unwrap();
            let next_entry = HandoffEntry {
                tab: &next,
                host_approved_tab: Some(&next),
                ..current_entry
            };
            assert!(
                policy
                    .redeem_handoff(&mut authority, &pending, next_entry, &req, now)
                    .is_none()
            );
            assert!(
                policy
                    .issue_handoff(&mut authority, next_entry, &req, now)
                    .is_some()
            );
        }
    }
}
