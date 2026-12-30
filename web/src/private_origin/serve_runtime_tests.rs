use axum::http::{Request, header};

use super::super::tests::{HOST, ORIGIN, fixture};
use super::{EntryError, Ingress, ServeConnection, ServePolicy};
use crate::private_origin::PrivateOrigin;

#[test]
fn navigation_and_upgrade_use_the_same_serve_entry_checks() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let connection = ServeConnection {
        local: evidence.backend,
        peer: evidence.peer,
    };

    for path in ["/", "/ws"] {
        let mut builder = Request::builder()
            .uri(path)
            .header(header::HOST, HOST)
            .header("forwarded", "proto=https;host=console.example:8443")
            .header("x-forwarded-for", "127.0.0.1")
            .header("tailscale-user-login", "operator@example.test");
        if path == "/ws" {
            builder = builder
                .header(header::ORIGIN, ORIGIN)
                .header(header::CONNECTION, "upgrade")
                .header(header::UPGRADE, "websocket");
        }
        let mut request = builder.body(()).unwrap();
        let check = |request: &Request<()>, evidence, connection| {
            ServePolicy::check(Some(&policy), evidence, connection, request)
        };
        assert_eq!(check(&request, Some(evidence), Some(connection)), Ok(()));
        assert_eq!(
            ServePolicy::check(None, Some(evidence), Some(connection), &request),
            Err(EntryError::MissingPolicy),
        );
        assert_eq!(
            check(&request, None, Some(connection)),
            Err(EntryError::MissingEvidence)
        );
        assert_eq!(
            check(&request, Some(evidence), None),
            Err(EntryError::MissingConnection)
        );

        for (denied, error) in [
            (
                super::EntryEvidence {
                    ingress: Ingress::PublicFunnel,
                    ..evidence
                },
                EntryError::Ingress,
            ),
            (
                super::EntryEvidence {
                    ingress: Ingress::Unknown,
                    ..evidence
                },
                EntryError::Ingress,
            ),
            (
                super::EntryEvidence {
                    approved_org_operator: false,
                    ..evidence
                },
                EntryError::Operator,
            ),
            (
                super::EntryEvidence {
                    password_verified: false,
                    ..evidence
                },
                EntryError::Password,
            ),
            (
                super::EntryEvidence {
                    host_approved_selection: None,
                    ..evidence
                },
                EntryError::Selection,
            ),
        ] {
            assert_eq!(check(&request, Some(denied), Some(connection)), Err(error));
        }

        for local in ["192.0.2.10:8443", "127.0.0.1:4443", "127.0.0.1:0"] {
            let wrong_socket = ServeConnection {
                local: local.parse().unwrap(),
                ..connection
            };
            assert_eq!(
                check(&request, Some(evidence), Some(wrong_socket)),
                Err(EntryError::Socket)
            );
        }
        let wrong_peer = ServeConnection {
            peer: "192.0.2.10:49152".parse().unwrap(),
            ..connection
        };
        assert_eq!(
            check(&request, Some(evidence), Some(wrong_peer)),
            Err(EntryError::Socket)
        );

        request
            .headers_mut()
            .insert(header::ORIGIN, "https://other.example".parse().unwrap());
        assert_eq!(
            check(&request, Some(evidence), Some(connection)),
            Err(EntryError::HostOrOrigin)
        );
        request.headers_mut().remove(header::ORIGIN);
        if path == "/ws" {
            assert_eq!(
                check(&request, Some(evidence), Some(connection)),
                Err(EntryError::HostOrOrigin)
            );
            *request.uri_mut() = "/other-upgrade".parse().unwrap();
            assert_eq!(
                check(&request, Some(evidence), Some(connection)),
                Err(EntryError::HostOrOrigin)
            );
        }
    }
}
