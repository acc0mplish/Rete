use super::{EntryEvidence, Ingress, PrivateOrigin, Selection, ServePolicy, share_link};

pub(super) const ORIGIN: &str = "https://console.example:8443";
pub(super) const HOST: &str = "console.example:8443";

pub(super) fn fixture(origin: &PrivateOrigin) -> (ServePolicy<'_>, EntryEvidence<'static>) {
    let selection = Selection {
        tab: "tab-1",
        target: "host-1",
    };
    let backend = "127.0.0.1:8443".parse().unwrap();
    (
        ServePolicy {
            origin,
            backend,
            local_selection: selection,
        },
        EntryEvidence {
            ingress: Ingress::PrivateHttps { origin: ORIGIN },
            backend,
            peer: "127.0.0.1:49152".parse().unwrap(),
            approved_org_operator: true,
            password_verified: true,
            host_approved_selection: Some(selection),
        },
    )
}

#[test]
fn share_value_is_only_the_canonical_https_origin() {
    for origin in [ORIGIN, "https://[::1]:8443"] {
        let parsed = PrivateOrigin::parse(origin).unwrap();
        let json = serde_json::to_string(share_link(&parsed)).unwrap();
        assert_eq!(json, format!("\"{origin}\""));
    }
    for suffix in [
        "/path-token",
        "?control=123456",
        "#approval",
        "/%0a",
        "\n",
        "\r",
        "\t",
    ] {
        assert!(PrivateOrigin::parse(&format!("{ORIGIN}{suffix}")).is_err());
    }
    assert!(PrivateOrigin::parse("https://secret@console.example").is_err());
}
