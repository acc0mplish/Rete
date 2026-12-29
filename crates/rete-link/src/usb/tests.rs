use super::*;

const SCOPE: Scope = Scope {
    session: 1,
    path: 2,
};
const SAMPLE: Measurement = Measurement {
    milliunits: -1234,
    unit: Unit::Volt,
};

fn enabled() -> Gates {
    Gates {
        policy_allows: true,
        feature_enabled: true,
        runtime_enabled: true,
        free_tier: true,
        controller_supported: true,
        host_supported: true,
        audit_available: true,
    }
}

fn attached(preview: &mut SerialPreview) -> Generation {
    preview
        .attach(DeviceKind::SyntheticSerialInstrument)
        .unwrap()
}

#[test]
fn blocks_unsupported_devices_and_requires_every_gate() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    for kind in [
        DeviceKind::SecurityKey,
        DeviceKind::Dongle,
        DeviceKind::Storage,
        DeviceKind::Hid,
        DeviceKind::Composite,
        DeviceKind::Isochronous,
        DeviceKind::Unknown,
    ] {
        assert_eq!(
            preview.attach(kind).unwrap_err(),
            Rejection::UnsupportedDevice(kind)
        );
    }
    for (gates, reason) in [
        (Gates::default(), Rejection::PolicyDenied),
        (
            Gates {
                feature_enabled: false,
                ..enabled()
            },
            Rejection::FeatureDisabled,
        ),
        (
            Gates {
                runtime_enabled: false,
                ..enabled()
            },
            Rejection::RuntimeDisabled,
        ),
        (
            Gates {
                free_tier: false,
                ..enabled()
            },
            Rejection::FreeTierRequired,
        ),
        (
            Gates {
                controller_supported: false,
                ..enabled()
            },
            Rejection::UnsupportedPeer,
        ),
        (
            Gates {
                host_supported: false,
                ..enabled()
            },
            Rejection::UnsupportedPeer,
        ),
        (
            Gates {
                audit_available: false,
                ..enabled()
            },
            Rejection::AuditUnavailable,
        ),
    ] {
        preview.update_gates(gates);
        assert_eq!(
            preview
                .attach(DeviceKind::SyntheticSerialInstrument)
                .unwrap_err(),
            reason
        );
    }
}

#[test]
fn approval_is_explicit_and_checks_session_path_and_attachment() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    let generation = attached(&mut preview);
    let foreign = attached(&mut SerialPreview::new(SCOPE, enabled()));
    assert_eq!(
        preview.receive(&generation, SAMPLE),
        Err(Rejection::NotApproved)
    );
    assert_eq!(
        preview.approve(SCOPE, &foreign),
        Err(Rejection::StaleGeneration)
    );
    for wrong in [
        Scope {
            session: 5,
            ..SCOPE
        },
        Scope { path: 5, ..SCOPE },
    ] {
        assert_eq!(
            preview.approve(wrong, &generation),
            Err(Rejection::WrongScope)
        );
    }
    preview.approve(SCOPE, &generation).unwrap();
    assert_eq!(preview.receive(&generation, SAMPLE), Ok(SAMPLE));
    let invalid = Measurement {
        milliunits: i32::MIN,
        ..SAMPLE
    };
    assert_eq!(
        preview.receive(&generation, invalid),
        Err(Rejection::InvalidMeasurement)
    );
    assert_eq!(
        preview.take_audit(),
        [
            AuditEvent::Approved(SCOPE),
            AuditEvent::SampleDelivered(SCOPE),
        ]
    );
}

#[test]
fn unplug_and_replacement_require_fresh_approval_and_reject_old_events() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    let initial = attached(&mut preview);
    preview.approve(SCOPE, &initial).unwrap();
    preview.unplug(&initial).unwrap();
    assert_eq!(
        preview.receive(&initial, SAMPLE),
        Err(Rejection::Disconnected)
    );
    let replacement = attached(&mut preview);
    assert_eq!(
        preview.approve(SCOPE, &initial),
        Err(Rejection::StaleGeneration)
    );
    assert_eq!(preview.unplug(&initial), Err(Rejection::StaleGeneration));
    assert_eq!(preview.revoke(&initial), Err(Rejection::StaleGeneration));
    assert_eq!(
        preview.receive(&replacement, SAMPLE),
        Err(Rejection::NotApproved)
    );
    preview.approve(SCOPE, &replacement).unwrap();
    assert_eq!(
        preview.receive(&initial, SAMPLE),
        Err(Rejection::StaleGeneration)
    );
    assert_eq!(preview.receive(&replacement, SAMPLE), Ok(SAMPLE));
    assert_eq!(
        preview.take_audit(),
        [
            AuditEvent::Approved(SCOPE),
            AuditEvent::Closed(SCOPE, Rejection::Disconnected),
            AuditEvent::Approved(SCOPE),
            AuditEvent::SampleDelivered(SCOPE),
        ]
    );
}

#[test]
fn revocation_blocks_pending_samples_without_affecting_another_session() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    let other_scope = Scope {
        session: 9,
        ..SCOPE
    };
    let mut other = SerialPreview::new(other_scope, enabled());
    let generation = attached(&mut preview);
    let other_generation = attached(&mut other);
    preview.approve(SCOPE, &generation).unwrap();
    other.approve(other_scope, &other_generation).unwrap();
    preview.revoke(&generation).unwrap();
    assert_eq!(
        preview.receive(&generation, SAMPLE),
        Err(Rejection::Revoked)
    );
    assert_eq!(preview.approve(SCOPE, &generation), Err(Rejection::Revoked));
    assert_eq!(other.receive(&other_generation, SAMPLE), Ok(SAMPLE));
    assert_eq!(
        preview.take_audit(),
        [
            AuditEvent::Approved(SCOPE),
            AuditEvent::Closed(SCOPE, Rejection::Revoked),
        ]
    );
}

#[test]
fn losing_a_gate_invalidates_approval_even_after_recovery() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    let generation = attached(&mut preview);
    preview.approve(SCOPE, &generation).unwrap();
    preview.update_gates(Gates {
        audit_available: false,
        ..enabled()
    });
    assert_eq!(
        preview.receive(&generation, SAMPLE),
        Err(Rejection::Revoked)
    );
    preview.update_gates(enabled());
    assert_eq!(
        preview.receive(&generation, SAMPLE),
        Err(Rejection::Revoked)
    );
    assert_eq!(
        preview.take_audit(),
        [
            AuditEvent::Approved(SCOPE),
            AuditEvent::Closed(SCOPE, Rejection::AuditUnavailable),
        ]
    );
}

#[test]
fn audit_backpressure_blocks_delivery_and_preserves_close_record() {
    let mut preview = SerialPreview::new(SCOPE, enabled());
    let generation = attached(&mut preview);
    preview.approve(SCOPE, &generation).unwrap();
    for _ in 0..AUDIT_CAPACITY - 2 {
        assert_eq!(preview.receive(&generation, SAMPLE), Ok(SAMPLE));
    }
    assert_eq!(
        preview.receive(&generation, SAMPLE),
        Err(Rejection::AuditUnavailable)
    );
    preview.unplug(&generation).unwrap();
    let replacement = attached(&mut preview);
    assert_eq!(
        preview.approve(SCOPE, &replacement),
        Err(Rejection::AuditUnavailable)
    );
    let audit = preview.take_audit();
    assert_eq!(audit.len(), AUDIT_CAPACITY);
    assert_eq!(
        audit.last(),
        Some(&AuditEvent::Closed(SCOPE, Rejection::Disconnected))
    );
    preview.approve(SCOPE, &replacement).unwrap();
    assert_eq!(preview.receive(&replacement, SAMPLE), Ok(SAMPLE));
}
