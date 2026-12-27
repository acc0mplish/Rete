//! M0-17 profile seed matrix tests.
//!
//! Expected tables are read from `seeds/profile_matrix.json`, which is
//! generated independently from PRD-1 section 7 and appendix H by
//! `scripts/generate_profile_matrix.py`. Each cell is compared against the
//! Rust profile implementation in `rete_module::profile`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{ModuleKind, Platform, Role};
use rete_module::profile::{
    BUILD_CELL_COUNT, BuildFeature, CURRENT_STAGE, DEFERRED_CELL_COUNT, GATE_CELL_COUNT,
    MATRIX_CELL_COUNT, NEW_MODULE_ENTRIES, Profile, ProfileError, SEED_CALC_CELL_COUNT, SeedUnit,
    Stage, compute_seed, parse_platform,
};

const ORACLE: &str = include_str!("../seeds/profile_matrix.json");

#[derive(Clone, Debug, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(BTreeMap<String, Json>),
}

impl Json {
    fn field(&self, name: &str) -> &Json {
        match self {
            Json::Object(map) => map
                .get(name)
                .unwrap_or_else(|| panic!("missing JSON field: {name}")),
            other => panic!("expected object for field {name}, got {other:?}"),
        }
    }

    fn optional_field(&self, name: &str) -> Option<&Json> {
        match self {
            Json::Object(map) => map.get(name),
            other => panic!("expected object for field {name}, got {other:?}"),
        }
    }

    fn as_str(&self) -> &str {
        match self {
            Json::String(value) => value,
            other => panic!("expected string, got {other:?}"),
        }
    }

    fn as_array(&self) -> &[Json] {
        match self {
            Json::Array(values) => values,
            other => panic!("expected array, got {other:?}"),
        }
    }

    fn as_number(&self) -> f64 {
        match self {
            Json::Number(value) => *value,
            other => panic!("expected number, got {other:?}"),
        }
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            bytes: text.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(byte) = self.bytes.get(self.pos) {
            if byte.is_ascii_whitespace() {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> Json {
        self.skip_ws();
        match self.bytes.get(self.pos).copied() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => Json::String(self.parse_string()),
            Some(b't') => {
                self.expect_literal("true");
                Json::Bool(true)
            }
            Some(b'f') => {
                self.expect_literal("false");
                Json::Bool(false)
            }
            Some(b'n') => {
                self.expect_literal("null");
                Json::Null
            }
            Some(byte) if byte == b'-' || byte.is_ascii_digit() => self.parse_number(),
            other => panic!("unexpected JSON byte at {}: {other:?}", self.pos),
        }
    }

    fn expect_literal(&mut self, literal: &str) {
        assert!(
            self.bytes[self.pos..].starts_with(literal.as_bytes()),
            "expected literal {literal} at {}",
            self.pos
        );
        self.pos += literal.len();
    }

    fn parse_string(&mut self) -> String {
        assert_eq!(self.bytes[self.pos], b'"');
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let byte = self.bytes[self.pos];
            self.pos += 1;
            match byte {
                b'"' => return out,
                b'\\' => {
                    let escaped = self.bytes[self.pos];
                    self.pos += 1;
                    match escaped {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                                .expect("utf8 hex");
                            let value = u32::from_str_radix(hex, 16).expect("hex");
                            out.push(char::from_u32(value).expect("unicode scalar"));
                            self.pos += 4;
                        }
                        other => panic!("unsupported escape: {other}"),
                    }
                }
                other => out.push(other as char),
            }
        }
        panic!("unterminated string");
    }

    fn parse_number(&mut self) -> Json {
        let start = self.pos;
        while let Some(byte) = self.bytes.get(self.pos) {
            if byte.is_ascii_digit() || matches!(byte, b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos]).expect("number utf8");
        Json::Number(text.parse().expect("number"))
    }

    fn parse_array(&mut self) -> Json {
        assert_eq!(self.bytes[self.pos], b'[');
        self.pos += 1;
        let mut values = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Json::Array(values);
        }
        loop {
            values.push(self.parse_value());
            self.skip_ws();
            match self.bytes.get(self.pos).copied() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Json::Array(values);
                }
                other => panic!("unexpected array separator at {}: {other:?}", self.pos),
            }
        }
    }

    fn parse_object(&mut self) -> Json {
        assert_eq!(self.bytes[self.pos], b'{');
        self.pos += 1;
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Json::Object(map);
        }
        loop {
            self.skip_ws();
            let key = self.parse_string();
            self.skip_ws();
            assert_eq!(self.bytes.get(self.pos), Some(&b':'));
            self.pos += 1;
            let value = self.parse_value();
            map.insert(key, value);
            self.skip_ws();
            match self.bytes.get(self.pos).copied() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Json::Object(map);
                }
                other => panic!("unexpected object separator at {}: {other:?}", self.pos),
            }
        }
    }
}

fn oracle() -> Json {
    let mut parser = Parser::new(ORACLE);
    let value = parser.parse_value();
    parser.skip_ws();
    value
}

struct Cell {
    id: String,
    profile: Profile,
    platforms: Vec<Platform>,
    stage: Stage,
    group: String,
    strength: String,
    exclusion: Option<BuildFeature>,
    expected: BTreeSet<SeedUnit>,
    shared_retained: BTreeSet<SeedUnit>,
    expected_diff_from_full: Option<BTreeSet<SeedUnit>>,
}

fn parse_role(value: &str) -> Role {
    match value.to_ascii_lowercase().as_str() {
        "host" => Role::Host,
        "controller" => Role::Controller,
        "relay" => Role::Relay,
        "agent" => Role::Agent,
        "local" => Role::Local,
        "server" => Role::Server,
        other => panic!("unknown role: {other}"),
    }
}

fn parse_units(value: &Json) -> BTreeSet<SeedUnit> {
    value
        .as_array()
        .iter()
        .map(|unit| {
            let parts = unit.as_array();
            assert_eq!(parts.len(), 2);
            SeedUnit::new(parts[0].as_str(), parse_role(parts[1].as_str()))
        })
        .collect()
}

fn parse_cells() -> Vec<Cell> {
    oracle()
        .field("cells")
        .as_array()
        .iter()
        .map(|cell| {
            let platforms = cell
                .field("platforms")
                .as_array()
                .iter()
                .map(|platform| parse_platform(platform.as_str()).expect("platform"))
                .collect();
            let exclusion = match cell.field("exclusion") {
                Json::Null => None,
                Json::String(value) => Some(BuildFeature::parse(value).expect("feature")),
                other => panic!("unexpected exclusion: {other:?}"),
            };
            let expected_diff_from_full = match cell.optional_field("expected_diff_from_full") {
                Some(Json::Array(_)) => Some(parse_units(cell.field("expected_diff_from_full"))),
                _ => None,
            };
            Cell {
                id: cell.field("id").as_str().to_owned(),
                profile: Profile::parse(cell.field("profile").as_str()).expect("profile"),
                platforms,
                stage: Stage::parse(cell.field("stage").as_str()).expect("stage"),
                group: cell.field("group").as_str().to_owned(),
                strength: cell.field("strength").as_str().to_owned(),
                exclusion,
                expected: parse_units(cell.field("expected_units")),
                shared_retained: parse_units(cell.field("shared_retained")),
                expected_diff_from_full,
            }
        })
        .collect()
}

fn cell<'a>(cells: &'a [Cell], id: &str) -> &'a Cell {
    cells
        .iter()
        .find(|cell| cell.id == id)
        .unwrap_or_else(|| panic!("missing cell {id}"))
}

#[test]
fn all_19_cells_match_independent_prd_oracle() {
    let cells = parse_cells();
    assert_eq!(cells.len(), MATRIX_CELL_COUNT);
    let manifests = seed_manifests();
    for cell in &cells {
        let actual = compute_seed(
            &manifests,
            cell.profile,
            &cell.platforms,
            cell.stage,
            cell.exclusion,
        )
        .unwrap_or_else(|error| panic!("seed calculation failed for {}: {error}", cell.id));
        assert_eq!(
            actual, cell.expected,
            "cell {} differs from PRD-1 independent oracle",
            cell.id
        );
    }
}

#[test]
fn frozen_counts_match_issue_contract() {
    let root = oracle();
    let counts = root.field("counts");
    assert_eq!(
        counts.field("cells").as_number() as usize,
        MATRIX_CELL_COUNT
    );
    assert_eq!(
        counts.field("build_cells").as_number() as usize,
        BUILD_CELL_COUNT
    );
    assert_eq!(
        counts.field("seed_calc_cells").as_number() as usize,
        SEED_CALC_CELL_COUNT
    );
    assert_eq!(
        counts.field("gate_strength_cells").as_number() as usize,
        GATE_CELL_COUNT
    );
    assert_eq!(
        counts.field("deferred_cells").as_number() as usize,
        DEFERRED_CELL_COUNT
    );
    assert_eq!(BUILD_CELL_COUNT + SEED_CALC_CELL_COUNT, MATRIX_CELL_COUNT);
    assert_eq!(GATE_CELL_COUNT + DEFERRED_CELL_COUNT, MATRIX_CELL_COUNT);
    assert_eq!(root.field("stage").as_str(), "M2");
    for profile in Profile::ALL {
        assert_eq!(profile.current_stage(), CURRENT_STAGE);
    }
    assert_eq!(CURRENT_STAGE, Stage(2));
}

#[test]
fn m2_gate_strength_cells_are_controller_agent_desktop_and_test_builds() {
    let cells = parse_cells();
    let gate: Vec<_> = cells
        .iter()
        .filter(|cell| cell.strength == "gate")
        .map(|cell| cell.id.as_str())
        .collect();
    assert_eq!(gate.len(), GATE_CELL_COUNT);
    for cell in &cells {
        let expected_strength = if cell.exclusion.is_some()
            || ((cell.profile == Profile::Controller || cell.profile == Profile::Agent)
                && cell.group == "build")
        {
            "gate"
        } else {
            "deferred"
        };
        assert_eq!(cell.strength, expected_strength, "cell {} strength", cell.id);
        assert_eq!(
            cell.group,
            if cell.exclusion.is_some() {
                "build"
            } else if cell.id.starts_with("controller-android")
                || cell.id.starts_with("controller-ios")
                || cell.id == "relay-server"
                || cell.id == "web-console-web-server"
            {
                "seed_calc"
            } else {
                "build"
            }
        );
    }
}

#[test]
fn test_builds_exclude_only_the_two_roles_and_keep_shared_dependencies() {
    let cells = parse_cells();
    for platform in ["windows", "macos", "linux"] {
        let full = cell(&cells, &format!("full-{platform}"));
        let no_terminal = cell(&cells, &format!("test-no-terminal-{platform}"));
        let no_mic = cell(&cells, &format!("test-no-mic-{platform}"));
        let expected_terminal_diff: BTreeSet<_> = BuildFeature::TestNoTerminal
            .excluded_units()
            .into_iter()
            .collect();
        let expected_mic_diff: BTreeSet<_> = BuildFeature::TestNoMic
            .excluded_units()
            .into_iter()
            .collect();
        let full_units = &full.expected;
        let terminal_diff: BTreeSet<_> = full_units
            .difference(&no_terminal.expected)
            .cloned()
            .collect();
        let mic_diff: BTreeSet<_> = full_units.difference(&no_mic.expected).cloned().collect();
        assert_eq!(terminal_diff, expected_terminal_diff, "{platform}");
        assert_eq!(mic_diff, expected_mic_diff, "{platform}");
        assert_eq!(
            no_terminal.expected_diff_from_full.as_ref().unwrap(),
            &expected_terminal_diff,
            "{platform}"
        );
        assert_eq!(
            no_mic.expected_diff_from_full.as_ref().unwrap(),
            &expected_mic_diff,
            "{platform}"
        );
        assert!(
            !no_terminal
                .expected
                .contains(&SeedUnit::new("terminal", Role::Host))
        );
        assert!(
            !no_terminal
                .expected
                .contains(&SeedUnit::new("terminal", Role::Controller))
        );
        assert!(
            !no_mic
                .expected
                .contains(&SeedUnit::new("media.mic", Role::Host))
        );
        assert!(
            !no_mic
                .expected
                .contains(&SeedUnit::new("media.mic", Role::Controller))
        );
        assert!(
            no_mic
                .expected
                .contains(&SeedUnit::new("media.opus", Role::Host))
        );
        assert!(
            no_mic
                .expected
                .contains(&SeedUnit::new("media.opus", Role::Controller))
        );
        assert!(
            no_terminal
                .expected
                .contains(&SeedUnit::new("core.identity", Role::Host))
        );
        if platform != "macos" {
            assert!(
                no_mic
                    .expected
                    .contains(&SeedUnit::new("usb.dock", Role::Host))
            );
        }
        assert!(
            no_mic
                .shared_retained
                .contains(&SeedUnit::new("media.opus", Role::Controller))
        );
        if platform != "macos" {
            assert!(
                no_mic
                    .shared_retained
                    .contains(&SeedUnit::new("usb.dock", Role::Host))
            );
        }
        assert!(
            no_terminal
                .shared_retained
                .contains(&SeedUnit::new("media.opus", Role::Host))
        );
        assert!(
            !no_terminal
                .shared_retained
                .contains(&SeedUnit::new("core.identity", Role::Host))
        );
        assert!(
            !no_terminal
                .shared_retained
                .contains(&SeedUnit::new("core.identity", Role::Controller))
        );
    }
}

#[test]
fn agent_seed_is_terminal_only_and_excludes_host_resources() {
    let cells = parse_cells();
    let agent = cell(&cells, "agent-macos");
    let expected: BTreeSet<_> = [
        "core.host",
        "core.identity",
        "core.link",
        "core.proto",
        "terminal",
    ]
    .into_iter()
    .map(|module| SeedUnit::new(module, Role::Agent))
    .collect();
    assert_eq!(agent.expected, expected);
    for forbidden in [
        "media.audio",
        "session.diagnostics",
        "core.capture-encode",
        "core.input",
        "display.topology",
        "terminal",
    ] {
        if forbidden == "terminal" {
            assert!(
                !agent
                    .expected
                    .contains(&SeedUnit::new("terminal", Role::Host))
            );
            assert!(
                !agent
                    .expected
                    .contains(&SeedUnit::new("terminal", Role::Controller))
            );
        } else {
            assert!(
                !agent
                    .expected
                    .iter()
                    .any(|unit| unit.module.as_str() == forbidden),
                "agent seed must not contain {forbidden}"
            );
        }
    }
    // New modules are in the entry table but M2 has not reached their M3+
    // entry stages, so the stage filter keeps them out of the seed.
    for rule in NEW_MODULE_ENTRIES {
        assert!(
            rule.entry_stage > 2,
            "M2 entry table unexpectedly reaches {} at M{}",
            rule.module,
            rule.entry_stage
        );
        assert!(
            !agent
                .expected
                .iter()
                .any(|unit| unit.module.as_str() == rule.module),
            "agent seed at M2 must not contain new module {}",
            rule.module
        );
    }
}

#[test]
fn controller_seeds_exclude_host_core_and_match_mobile_platform_filter() {
    let cells = parse_cells();
    let desktop = cell(&cells, "controller-macos");
    for forbidden in ["core.host", "core.input", "core.capture-encode"] {
        assert!(
            !desktop
                .expected
                .iter()
                .any(|unit| unit.module.as_str() == forbidden)
        );
    }
    assert!(
        desktop
            .expected
            .contains(&SeedUnit::new("core.controller", Role::Controller))
    );
    assert!(
        desktop
            .expected
            .contains(&SeedUnit::new("core.identity", Role::Controller))
    );
    assert!(
        desktop
            .expected
            .contains(&SeedUnit::new("core.ui-shell", Role::Local))
    );
    assert!(
        desktop
            .expected
            .contains(&SeedUnit::new("media.metal-decode", Role::Controller))
    );
    assert!(
        desktop
            .expected
            .contains(&SeedUnit::new("system.autostart", Role::Local))
    );
    let linux = cell(&cells, "controller-linux");
    assert!(
        !linux
            .expected
            .contains(&SeedUnit::new("media.metal-decode", Role::Controller))
    );
    assert!(
        !linux
            .expected
            .contains(&SeedUnit::new("system.autostart", Role::Local))
    );
    let android = cell(&cells, "controller-android");
    assert_eq!(android.group, "seed_calc");
    for local_platform_ui in [
        "system.tray",
        "system.autostart",
        "system.popout",
        "system.wallpaper",
        "system.update",
    ] {
        assert!(
            !android
                .expected
                .iter()
                .any(|unit| unit.module.as_str() == local_platform_ui)
        );
    }
    assert!(
        android
            .expected
            .contains(&SeedUnit::new("devices.address-book", Role::Local))
    );
    assert!(
        android
            .expected
            .contains(&SeedUnit::new("core.ui-shell", Role::Local))
    );
    assert!(
        !android
            .expected
            .contains(&SeedUnit::new("media.camera", Role::Controller))
    );
    assert_eq!(
        cell(&cells, "controller-android").expected,
        cell(&cells, "controller-ios").expected
    );
}

#[test]
fn relay_and_web_console_seeds_are_frozen() {
    let cells = parse_cells();
    let relay = cell(&cells, "relay-server");
    let relay_expected: BTreeSet<_> = [
        ("core.link", Role::Relay),
        ("core.proto", Role::Relay),
        ("server.codes", Role::Relay),
        ("server.limits", Role::Relay),
        ("server.relay", Role::Relay),
    ]
    .into_iter()
    .map(|(module, role)| SeedUnit::new(module, role))
    .collect();
    assert_eq!(relay.expected, relay_expected);
    assert_eq!(relay.group, "seed_calc");
    let web = cell(&cells, "web-console-web-server");
    assert!(
        web.expected
            .contains(&SeedUnit::new("server.web-console", Role::Server))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("console.web", Role::Local))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("core.controller", Role::Controller))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("media.audio", Role::Controller))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("clipboard.text-image", Role::Controller))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("clipboard.files", Role::Controller))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("media.opus", Role::Controller))
    );
    assert!(
        web.expected
            .contains(&SeedUnit::new("clipboard.backend", Role::Controller))
    );
    assert!(
        !web.expected
            .contains(&SeedUnit::new("core.identity", Role::Controller))
    );
    assert!(
        !web.expected
            .contains(&SeedUnit::new("core.ui-shell", Role::Local))
    );
    assert!(
        !web.expected
            .contains(&SeedUnit::new("media.metal-decode", Role::Controller))
    );
    assert_eq!(web.group, "seed_calc");
}

#[test]
fn shared_retained_entries_are_consistent_with_the_inclusion_set() {
    let cells = parse_cells();
    for cell in &cells {
        for unit in &cell.shared_retained {
            assert!(
                cell.expected.contains(unit),
                "cell {} requires retained shared unit {unit} outside inclusion",
                cell.id
            );
        }
        for unit in &cell.expected {
            if let Some(manifest) = seed_manifests()
                .into_iter()
                .find(|manifest| manifest.id.as_str() == unit.module.as_str())
            {
                if manifest.kind == ModuleKind::Shared {
                    assert!(
                        cell.shared_retained.contains(unit),
                        "cell {} drops shared module {unit}",
                        cell.id
                    );
                } else {
                    assert!(
                        !cell.shared_retained.contains(unit),
                        "cell {} marks non-Shared module {unit} as shared retained",
                        cell.id
                    );
                }
            }
        }
    }
}

#[test]
fn parser_rejects_unknown_profile_stage_platform_and_feature() {
    assert_eq!(
        Profile::parse("nope"),
        Err(ProfileError::UnknownProfile("nope".to_owned()))
    );
    assert_eq!(
        Stage::parse("M9"),
        Err(ProfileError::UnknownStage("M9".to_owned()))
    );
    assert_eq!(
        parse_platform("Plan9"),
        Err(ProfileError::UnknownPlatform("Plan9".to_owned()))
    );
    assert_eq!(
        BuildFeature::parse("test-no-everything"),
        Err(ProfileError::UnknownBuildFeature(
            "test-no-everything".to_owned()
        ))
    );
    assert_eq!(
        compute_seed(
            &seed_manifests(),
            Profile::Controller,
            &[Platform::Macos],
            CURRENT_STAGE,
            Some(BuildFeature::TestNoMic),
        ),
        Err(ProfileError::ExclusionRequiresFullProfile)
    );
}

#[test]
fn profile_matrix_oracle_is_ascii_and_generated_from_prd1() {
    assert!(ORACLE.is_ascii(), "oracle must stay ASCII");
    let root = oracle();
    assert!(
        root.field("source")
            .as_str()
            .contains("PRD-1-module-foundation.md")
    );
    assert!(
        root.field("source")
            .as_str()
            .contains("independent of Rust implementation")
    );
    let path: PathBuf = [env!("CARGO_MANIFEST_DIR"), "seeds", "profile_matrix.json"]
        .iter()
        .collect();
    let on_disk = fs::read_to_string(&path).expect("oracle file on disk");
    assert_eq!(on_disk, ORACLE, "include_str and on-disk oracle must match");
}
