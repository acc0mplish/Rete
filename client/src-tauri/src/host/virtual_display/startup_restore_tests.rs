use std::{cell::Cell, time::Instant};

use super::super::super::{
    plan::{Facts, Plan, Step, Wants},
    restore_guard::Purpose,
};

#[test]
fn startup_recovery_without_departure_disables_only_owned_enabled_driver() {
    let wants = Wants::default();
    let now = Instant::now();
    assert_eq!(
        Plan::new(true).step(wants, &Facts::default(), now),
        Step::Restore
    );

    // Both plans initially see an enabled driver. The guard must read it again.
    let snapshot = Facts {
        enabled: true,
        ..Facts::default()
    };
    for (owned, enabled, isolated_step, ordinary_step, retained) in [
        (true, Some(true), Step::Disable, Step::Disable, true),
        (true, None, Step::Restore, Step::Idle, true),
        (true, Some(false), Step::Restore, Step::Idle, false),
        (false, Some(true), Step::Restore, Step::Idle, false),
        (false, None, Step::Restore, Step::Idle, false),
        (false, Some(false), Step::Restore, Step::Idle, false),
    ] {
        for (isolated, expected_purpose, expected_step) in [
            (true, Purpose::RestorePrivacy, isolated_step),
            (false, Purpose::Planned, ordinary_step),
        ] {
            let mut plan = Plan::new(isolated);
            assert_eq!(plan.step(wants, &snapshot, now), Step::Disable);

            for (privacy, expected, expected_owner, enabled_calls) in [
                (false, expected_step, retained, 1),
                (true, Step::Idle, owned, 0),
            ] {
                let wants = Wants { privacy, ..wants };
                let context = format!(
                    "isolated={isolated} privacy={privacy} owned={owned} enabled={enabled:?}"
                );
                let purpose = Purpose::planned(&plan, wants, false);
                assert_eq!(purpose, expected_purpose, "{context}");
                let mut managed = owned;
                let calls = Cell::new(0);
                let action = purpose.decide(
                    &plan,
                    wants,
                    &mut managed,
                    || {
                        calls.set(calls.get() + 1);
                        enabled
                    },
                    || panic!("startup must skip the departure facts callback: {context}"),
                );
                assert_eq!(action, expected, "{context}");
                assert_eq!(managed, expected_owner, "{context}");
                assert_eq!(calls.get(), enabled_calls, "{context}");
            }
        }
    }
}
