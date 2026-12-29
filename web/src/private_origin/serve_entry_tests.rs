use std::time::Instant;

use axum::http::{Request, header};

use crate::identity::serve_bridge::{ServeAuthority, ServeController};

use super::{
    EntryEvidence, Ingress, PrivateOrigin,
    identity::HandoffEntry,
    tests::{HOST, ORIGIN, fixture},
};

pub(super) fn request(host: &str, origin: &str) -> Request<()> {
    Request::builder()
        .uri("/ws")
        .header(header::HOST, host)
        .header(header::ORIGIN, origin)
        .body(())
        .unwrap()
}

#[test]
fn rechecks_all_serve_entry_evidence_before_issuing_or_redeeming() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let mut authority = ServeAuthority::synthetic();
    let controller = ServeController::new("org", "issuer", "user", "device");
    assert!(authority.login(&controller).is_none());
    authority.approve(&controller);
    let login = authority.login(&controller).unwrap();
    let tab = authority.open_tab("tab-1", &login).unwrap();
    let other_tab = authority.open_tab("tab-2", &login).unwrap();
    let entry = HandoffEntry {
        evidence,
        tab: &tab,
        host_approved_tab: Some(&tab),
        redirect_origin: ORIGIN,
    };
    let now = Instant::now();
    let req = request(HOST, ORIGIN);
    let grant = policy
        .issue_handoff(&mut authority, entry, &req, now)
        .unwrap();

    for denied in [
        EntryEvidence {
            approved_org_operator: false,
            ..evidence
        },
        EntryEvidence {
            password_verified: false,
            ..evidence
        },
        EntryEvidence {
            host_approved_selection: None,
            ..evidence
        },
        EntryEvidence {
            ingress: Ingress::PublicFunnel,
            ..evidence
        },
        EntryEvidence {
            ingress: Ingress::Unknown,
            ..evidence
        },
    ] {
        let denied = HandoffEntry {
            evidence: denied,
            ..entry
        };
        assert!(
            policy
                .issue_handoff(&mut authority, denied, &req, now)
                .is_none()
        );
        assert!(
            policy
                .redeem_handoff(&mut authority, &grant, denied, &req, now)
                .is_none()
        );
    }

    for denied in [
        HandoffEntry {
            host_approved_tab: None,
            ..entry
        },
        HandoffEntry {
            host_approved_tab: Some(&other_tab),
            ..entry
        },
        HandoffEntry {
            redirect_origin: "https://other.example",
            ..entry
        },
    ] {
        assert!(
            policy
                .issue_handoff(&mut authority, denied, &req, now)
                .is_none()
        );
        assert!(
            policy
                .redeem_handoff(&mut authority, &grant, denied, &req, now)
                .is_none()
        );
    }

    for header in [header::HOST, header::ORIGIN] {
        let mut denied = request(HOST, ORIGIN);
        denied.headers_mut().remove(header);
        assert!(
            policy
                .issue_handoff(&mut authority, entry, &denied, now)
                .is_none()
        );
        assert!(
            policy
                .redeem_handoff(&mut authority, &grant, entry, &denied, now)
                .is_none()
        );
    }
    assert!(
        policy
            .redeem_handoff(&mut authority, &grant, entry, &req, now)
            .is_some()
    );
    assert!(
        policy
            .redeem_handoff(&mut authority, &grant, entry, &req, now)
            .is_none()
    );
}
