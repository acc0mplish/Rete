use std::collections::BTreeSet;

use rete_module::manifest::{Platform, Role};
use rete_module::profile::{BuildFeature, Profile, SeedUnit};

const ORACLE: &str = include_str!("../../seeds/profile_matrix.json");

pub(super) struct Cell {
    pub id: String,
    pub profile: Profile,
    pub platforms: Vec<Platform>,
    pub exclusion: Option<BuildFeature>,
}

impl Cell {
    pub fn expected_seed(&self) -> BTreeSet<SeedUnit> {
        // Read only expected_units from the existing generated PRD-1 oracle.
        // Anchor on the cell and stop before the next cell or metadata field.
        let id = format!("\n   \"id\": \"{}\",\n", self.id);
        let (_, body) = ORACLE.split_once(&id).expect("oracle cell");
        let body = body.split("\n   \"id\": ").next().unwrap();
        let (_, units) = body
            .split_once("\n   \"expected_units\": [\n")
            .expect("oracle expected_units");
        let (units, _) = units.split_once("\n   ]").expect("end of expected_units");
        let mut units = units.split('"').skip(1).step_by(2);
        let mut seed = BTreeSet::new();
        while let Some(module) = units.next() {
            let role = units.next().expect("oracle unit role");
            let role = Role::ALL
                .into_iter()
                .find(|candidate| candidate.key().eq_ignore_ascii_case(role))
                .expect("known oracle role");
            assert!(seed.insert(SeedUnit::new(module, role)), "{}", self.id);
        }
        assert!(!seed.is_empty(), "{}", self.id);
        seed
    }
}

pub(super) fn cells() -> Vec<Cell> {
    use Platform::{Android, Ios, Linux, Macos, Server, Web, Windows};

    let mut cells = Vec::new();
    for (label, profile, exclusion) in [
        ("full", Profile::Full, None),
        ("controller", Profile::Controller, None),
        ("agent", Profile::Agent, None),
        (
            "test-no-terminal",
            Profile::Full,
            Some(BuildFeature::TestNoTerminal),
        ),
        ("test-no-mic", Profile::Full, Some(BuildFeature::TestNoMic)),
    ] {
        for platform in [Windows, Macos, Linux] {
            cells.push(Cell {
                id: format!("{label}-{}", platform.as_str().to_ascii_lowercase()),
                profile,
                platforms: vec![platform],
                exclusion,
            });
        }
    }
    for (id, profile, platforms) in [
        ("controller-android", Profile::Controller, vec![Android]),
        ("controller-ios", Profile::Controller, vec![Ios]),
        ("relay-server", Profile::Relay, vec![Server]),
        (
            "web-console-web-server",
            Profile::WebConsole,
            vec![Web, Server],
        ),
    ] {
        cells.push(Cell {
            id: id.to_owned(),
            profile,
            platforms,
            exclusion: None,
        });
    }
    cells
}

use super::Coverage;

pub(super) fn assert_representative(
    cell: &str,
    platform: Platform,
    role: Role,
    id: &str,
    actual: Coverage,
) -> bool {
    use Coverage::*;
    let expected = match (cell, platform, role, id) {
        ("full-windows", Platform::Windows, Role::Host, "app.remote") => Included,
        ("full-macos", Platform::Macos, Role::Host, "app.remote") => UnsupportedPlatform,
        ("controller-macos", Platform::Macos, Role::Host, "terminal") => ExcludedSeed,
        ("agent-linux", Platform::Linux, Role::Agent, "terminal") => Included,
        ("agent-linux", Platform::Linux, Role::Agent, "media.audio") => ExcludedSeed,
        ("controller-android", Platform::Android, Role::Local, "devices.address-book") => Included,
        ("test-no-terminal-windows", Platform::Windows, Role::Controller, "terminal") => {
            ExcludedSeed
        }
        ("test-no-mic-linux", Platform::Linux, Role::Host, "media.mic") => ExcludedSeed,
        ("relay-server", Platform::Server, Role::Relay, "terminal") => UndeclaredRole,
        ("web-console-web-server", Platform::Web, Role::Local, "console.web") => Included,
        ("web-console-web-server", Platform::Server, Role::Local, "console.web") => {
            UnsupportedPlatform
        }
        _ => return false,
    };
    assert_eq!(actual, expected, "{cell}/{platform:?}/{role:?}/{id}");
    true
}
