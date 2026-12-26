//! Frozen manifest catalog tables.
//!
//! Sources:
//!
//! * PRD-1 section 7: 61-module kind/roles/platforms table, residual field
//!   rules (`entitlement`, `sharing`, `default_enabled`, `session_modes`,
//!   `policy_tags`, `permissions[]`, `protocol`, `tombstone_extension_id`,
//!   `read_only_semantics`).
//! * PRD-1 section 6: `read_only` semantics table.
//! * PRD-2 appendix C: extension_id assignments and tombstones.
//! * PRD-2 appendix G: per-module protocol numbers (including test-build
//!   synthetic modules 60000..=60002).
//! * PRD-2 appendix I: per-module action index.

use super::types::{
    AdvertisedActions, DropPolicy, GrantId, Lane, ModuleKind, Permission, PermissionGrant,
    Platform, ProtocolSpec, ReadOnlyKind, Role, SessionMode, SettingsSchema, Sharing,
};

/// Kind, roles and role-keyed platforms of one module from the 61-module table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModuleSpec {
    /// Module identifier from the 61-module table.
    pub id: &'static str,
    /// Frozen module kind.
    pub kind: ModuleKind,
    /// Frozen role list.
    pub roles: &'static [Role],
    /// Frozen role-keyed platform lists.
    pub platforms: RolePlatformSets,
}

impl ModuleSpec {
    /// Returns the platform list declared for `role`.
    pub fn platforms_for(&self, role: Role) -> &'static [Platform] {
        self.platforms.for_role(role)
    }
}

/// Static role-keyed platform lists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RolePlatformSets {
    /// Host platforms.
    pub host: &'static [Platform],
    /// Controller platforms.
    pub controller: &'static [Platform],
    /// Relay platforms.
    pub relay: &'static [Platform],
    /// Agent platforms.
    pub agent: &'static [Platform],
    /// Local platforms.
    pub local: &'static [Platform],
    /// Server platforms.
    pub server: &'static [Platform],
}

impl RolePlatformSets {
    /// Returns the platform list for `role`.
    pub fn for_role(&self, role: Role) -> &'static [Platform] {
        match role {
            Role::Host => self.host,
            Role::Controller => self.controller,
            Role::Relay => self.relay,
            Role::Agent => self.agent,
            Role::Local => self.local,
            Role::Server => self.server,
        }
    }
}

static MODULE_SPECS: [ModuleSpec; 61] = [
    ModuleSpec {
        id: "core.proto",
        kind: ModuleKind::Core,
        roles: &[
            Role::Host,
            Role::Controller,
            Role::Relay,
            Role::Agent,
            Role::Local,
            Role::Server,
        ],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[Platform::Server],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "core.link",
        kind: ModuleKind::Core,
        roles: &[
            Role::Host,
            Role::Controller,
            Role::Relay,
            Role::Agent,
            Role::Local,
            Role::Server,
        ],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[Platform::Server],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "core.host",
        kind: ModuleKind::Core,
        roles: &[Role::Host, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "core.controller",
        kind: ModuleKind::Core,
        roles: &[Role::Controller],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "core.identity",
        kind: ModuleKind::Core,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "core.input",
        kind: ModuleKind::Core,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "core.capture-encode",
        kind: ModuleKind::Core,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "core.ui-shell",
        kind: ModuleKind::Core,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            server: &[],
        },
    },
    ModuleSpec {
        id: "usb.dock",
        kind: ModuleKind::Shared,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Linux],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "codec.riv",
        kind: ModuleKind::Shared,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "media.opus",
        kind: ModuleKind::Shared,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "display.topology",
        kind: ModuleKind::Shared,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos, Platform::Linux],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "clipboard.backend",
        kind: ModuleKind::Shared,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.diagnostics",
        kind: ModuleKind::Shared,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "media.metal-decode",
        kind: ModuleKind::Shared,
        roles: &[Role::Controller],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[Platform::Macos],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "media.audio",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "media.mic",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "media.camera",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Linux],
            controller: &[Platform::Windows, Platform::Macos, Platform::Linux],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "input.gamepad",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Linux],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "display.virtual",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "display.privacy",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "display.extension",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "app.remote",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.annotation",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "clipboard.text-image",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "clipboard.files",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "terminal",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos, Platform::Linux],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.view-only",
        kind: ModuleKind::Optional,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.device-action",
        kind: ModuleKind::Optional,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.host-mute",
        kind: ModuleKind::Optional,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.direct",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "console.web",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Web],
            server: &[],
        },
    },
    ModuleSpec {
        id: "console.tv",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Android],
            server: &[],
        },
    },
    ModuleSpec {
        id: "devices.address-book",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.update",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.tray",
        kind: ModuleKind::Platform,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.autostart",
        kind: ModuleKind::Platform,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.wallpaper",
        kind: ModuleKind::Platform,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.popout",
        kind: ModuleKind::Platform,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.awdl",
        kind: ModuleKind::Platform,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Macos],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.power",
        kind: ModuleKind::Platform,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "host.winsvc",
        kind: ModuleKind::Platform,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Windows],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "system.maintenance",
        kind: ModuleKind::Platform,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "platform.capture-backends",
        kind: ModuleKind::Platform,
        roles: &[Role::Host],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos, Platform::Linux],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "server.relay",
        kind: ModuleKind::Server,
        roles: &[Role::Relay],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[Platform::Server],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "server.codes",
        kind: ModuleKind::Server,
        roles: &[Role::Relay],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[Platform::Server],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "server.limits",
        kind: ModuleKind::Server,
        roles: &[Role::Relay],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[Platform::Server],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "server.web-console",
        kind: ModuleKind::Server,
        roles: &[Role::Server],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "account.fleet",
        kind: ModuleKind::Server,
        roles: &[Role::Server],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "policy.org",
        kind: ModuleKind::Server,
        roles: &[Role::Server],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "audit.collect",
        kind: ModuleKind::Server,
        roles: &[Role::Server],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "files.manager",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "automation.cli",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "automation.mcp",
        kind: ModuleKind::Optional,
        roles: &[Role::Local, Role::Agent],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
    ModuleSpec {
        id: "net.port-forward",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "session.recording",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
            ],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "ops.wall",
        kind: ModuleKind::Optional,
        roles: &[Role::Controller],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "ops.power",
        kind: ModuleKind::Optional,
        roles: &[Role::Host, Role::Controller],
        platforms: RolePlatformSets {
            host: &[Platform::Windows, Platform::Macos],
            controller: &[
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "relay.managed",
        kind: ModuleKind::Server,
        roles: &[Role::Server],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[],
            server: &[Platform::Server],
        },
    },
    ModuleSpec {
        id: "agent.headless",
        kind: ModuleKind::Optional,
        roles: &[Role::Agent],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[Platform::Windows, Platform::Macos, Platform::Linux],
            local: &[],
            server: &[],
        },
    },
    ModuleSpec {
        id: "ui.branding",
        kind: ModuleKind::Optional,
        roles: &[Role::Local],
        platforms: RolePlatformSets {
            host: &[],
            controller: &[],
            relay: &[],
            agent: &[],
            local: &[Platform::Windows, Platform::Macos, Platform::Linux],
            server: &[],
        },
    },
];

/// Returns the 61-module catalog in PRD-1 section 7 table order.
pub fn module_specs() -> &'static [ModuleSpec] {
    &MODULE_SPECS
}

/// Looks up a module in the 61-module catalog.
pub fn module_spec(id: &str) -> Option<&'static ModuleSpec> {
    MODULE_SPECS.iter().find(|spec| spec.id == id)
}

/// Returns the 13 modules introduced by the modularization entry table
/// (PRD-1 appendix H).
pub fn is_new_module(id: &str) -> bool {
    matches!(
        id,
        "audit.collect"
            | "files.manager"
            | "net.port-forward"
            | "automation.cli"
            | "automation.mcp"
            | "agent.headless"
            | "account.fleet"
            | "policy.org"
            | "session.recording"
            | "ops.wall"
            | "ops.power"
            | "relay.managed"
            | "ui.branding"
    )
}

/// Returns the frozen entitlement value: only `ui.branding` carries a grant.
pub fn entitlement(id: &str) -> Option<GrantId> {
    if id == GrantId::UI_BRANDING {
        Some(GrantId::ui_branding())
    } else {
        None
    }
}

/// Returns the frozen sharing rule for a catalog module.
pub fn sharing(id: &str) -> Option<Sharing> {
    module_spec(id)?;
    Some(match id {
        "media.mic" | "display.privacy" | "display.virtual" => Sharing::Exclusive,
        _ => Sharing::Shared,
    })
}

/// Returns the frozen default-enabled value for a catalog module.
pub fn default_enabled(id: &str) -> Option<bool> {
    let spec = module_spec(id)?;
    Some(match spec.kind {
        ModuleKind::Core | ModuleKind::Shared | ModuleKind::Platform => true,
        ModuleKind::Optional => !is_new_module(id),
        ModuleKind::Server => false,
    })
}

/// Frozen M1 safe default for the `media.mic` datagram rate cap.
///
/// The mic path sends one 20 ms Opus frame per datagram (`AUDIO_FRAME_MS`),
/// which is 50 datagrams/second nominally. The cap allows 2x headroom for
/// capture scheduling jitter and clock drift while bounding worst-case wire
/// bytes at 100 x `datagram::MAX` (1000 B) = 100 kB/s.
pub const MEDIA_MIC_MAX_DATAGRAM_RATE_PER_SEC: u32 = 100;

/// Returns the frozen `max_datagram_rate_per_sec` value for a catalog module.
///
/// Only `media.mic` declares a cap (PRD-3 section 15.2); every other module
/// returns `None`.
pub fn max_datagram_rate_per_sec(id: &str) -> Option<u32> {
    match id {
        "media.mic" => Some(MEDIA_MIC_MAX_DATAGRAM_RATE_PER_SEC),
        _ => None,
    }
}

/// Returns the frozen `read_only_semantics` table entry, if any.
pub fn read_only_semantics(id: &str) -> Option<ReadOnlyKind> {
    match id {
        "terminal" => Some(ReadOnlyKind::OutputOnly),
        "media.mic" => Some(ReadOnlyKind::InjectBlocked),
        "clipboard.files" | "files.manager" | "clipboard.text-image" => {
            Some(ReadOnlyKind::DownloadOnly)
        }
        "app.remote" | "display.virtual" | "display.extension" | "media.camera"
        | "session.view-only" => Some(ReadOnlyKind::ViewOnly),
        _ => None,
    }
}

const MODES_TERMINAL: &[SessionMode] = &[SessionMode::Terminal];
const MODES_APPLICATION: &[SessionMode] = &[SessionMode::Application];
const MODES_DESKTOP_EXTENSION: &[SessionMode] = &[SessionMode::Desktop, SessionMode::Extension];
const MODES_VIEW_ONLY: &[SessionMode] = &[SessionMode::ViewOnly];
const MODES_DEVICE_ACTION: &[SessionMode] = &[SessionMode::DeviceAction];
const MODES_AUDIO: &[SessionMode] = &[
    SessionMode::Desktop,
    SessionMode::ViewOnly,
    SessionMode::Extension,
];
const MODES_DIRECT: &[SessionMode] = &[
    SessionMode::Desktop,
    SessionMode::Terminal,
    SessionMode::Application,
    SessionMode::ViewOnly,
    SessionMode::Extension,
];
const MODES_DESKTOP_MODULE_STANDALONE: &[SessionMode] =
    &[SessionMode::Desktop, SessionMode::ModuleStandalone];
const MODES_DESKTOP_APPLICATION_EXTENSION: &[SessionMode] = &[
    SessionMode::Desktop,
    SessionMode::Application,
    SessionMode::Extension,
];

/// Returns the frozen `session_modes` list. An empty slice means the default
/// Desktop-only rule for gated modules.
pub fn session_modes(id: &str) -> &'static [SessionMode] {
    match id {
        "terminal" => MODES_TERMINAL,
        "app.remote" => MODES_APPLICATION,
        "display.extension" => MODES_DESKTOP_EXTENSION,
        "session.view-only" => MODES_VIEW_ONLY,
        "session.device-action" => MODES_DEVICE_ACTION,
        "media.audio" => MODES_AUDIO,
        "session.direct" => MODES_DIRECT,
        "media.mic" | "input.gamepad" | "session.host-mute" => MODES_DESKTOP_EXTENSION,
        "files.manager" | "net.port-forward" => MODES_DESKTOP_MODULE_STANDALONE,
        "clipboard.text-image" | "clipboard.files" => MODES_DESKTOP_APPLICATION_EXTENSION,
        _ => &[],
    }
}

/// Modules allowed to declare `SessionMode::ModuleStandalone` (PRD-2 section 8).
pub fn module_standalone_allowed(id: &str) -> bool {
    matches!(id, "files.manager" | "net.port-forward")
}

/// Returns the frozen `policy_tags` reverse mapping from PRD-3 section 9.
pub fn policy_tags(id: &str) -> &'static [&'static str] {
    match id {
        "terminal" | "automation.cli" | "automation.mcp" => &["shell"],
        "clipboard.files" | "files.manager" => &["file-transfer"],
        "net.port-forward" | "session.direct" => &["network"],
        "media.camera" | "media.mic" | "session.recording" => &["capture"],
        "input.gamepad" | "usb.dock" => &["input"],
        _ => &[],
    }
}

/// Declared permission set frozen by PRD-1 section 7.
pub fn declared_permissions(id: &str) -> &'static [Permission] {
    match id {
        "media.mic" | "media.audio" => &[Permission::Microphone],
        "media.camera" => &[Permission::Camera],
        "core.capture-encode" => &[Permission::ScreenCapture],
        "core.input" => &[Permission::Accessibility, Permission::InputInjection],
        "display.virtual" => &[Permission::DriverInstall],
        "system.autostart" => &[Permission::Autostart],
        "clipboard.files" | "files.manager" => &[Permission::FileAccess],
        "core.host" | "server.relay" => &[Permission::NetworkListen],
        _ => &[],
    }
}

struct PermissionRequirement {
    permission: Permission,
    roles: &'static [Role],
    platforms: &'static [Platform],
}

const PERMISSION_REQUIREMENTS: [PermissionRequirement; 9] = [
    PermissionRequirement {
        permission: Permission::Microphone,
        roles: &[Role::Host, Role::Controller, Role::Agent],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
            Platform::Ios,
        ],
    },
    PermissionRequirement {
        permission: Permission::Camera,
        roles: &[Role::Host, Role::Controller],
        platforms: &[Platform::Windows, Platform::Macos, Platform::Linux],
    },
    PermissionRequirement {
        permission: Permission::Accessibility,
        roles: &[Role::Host],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
        ],
    },
    PermissionRequirement {
        permission: Permission::ScreenCapture,
        roles: &[Role::Host],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
            Platform::Ios,
        ],
    },
    PermissionRequirement {
        permission: Permission::InputInjection,
        roles: &[Role::Host],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
        ],
    },
    PermissionRequirement {
        permission: Permission::DriverInstall,
        roles: &[Role::Host, Role::Local],
        platforms: &[Platform::Windows, Platform::Macos, Platform::Linux],
    },
    PermissionRequirement {
        permission: Permission::Autostart,
        roles: &[Role::Local],
        platforms: &[Platform::Windows, Platform::Macos],
    },
    PermissionRequirement {
        permission: Permission::FileAccess,
        roles: &[Role::Host, Role::Controller, Role::Local, Role::Agent],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Ios,
            Platform::Web,
        ],
    },
    PermissionRequirement {
        permission: Permission::NetworkListen,
        roles: &[Role::Host, Role::Relay, Role::Server, Role::Agent],
        platforms: &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Ios,
            Platform::Server,
        ],
    },
];

fn permission_requirement(permission: Permission) -> &'static PermissionRequirement {
    PERMISSION_REQUIREMENTS
        .iter()
        .find(|requirement| requirement.permission == permission)
        .expect("Permission enum and requirement table are both exhaustive")
}

/// Returns the roles that may declare `permission` in the Permission table.
pub fn permission_roles(permission: Permission) -> &'static [Role] {
    permission_requirement(permission).roles
}

/// Returns the platforms whose Permission table cell is not `—`.
pub fn permission_platforms(permission: Permission) -> &'static [Platform] {
    permission_requirement(permission).platforms
}

/// Returns whether `role` is in the Permission table's declaration roles.
pub fn permission_allows_role(permission: Permission, role: Role) -> bool {
    permission_roles(permission).contains(&role)
}

/// Returns whether `(permission, platform)` is not a `—` cell.
pub fn permission_platform_cell(permission: Permission, platform: Platform) -> bool {
    permission_platforms(permission).contains(&platform)
}

/// Returns the canonical `permissions[]` list for a catalog module.
///
/// One item per `(permission, role)`, roles always a single role, effective
/// platforms intersected with the module's role platforms, ordered by
/// `Permission` then `Role`. Unknown or permissionless modules return an empty
/// list.
pub fn permissions(id: &str) -> Vec<PermissionGrant> {
    let Some(spec) = module_spec(id) else {
        return Vec::new();
    };
    let declared = declared_permissions(id);
    let mut grants = Vec::new();
    for permission in Permission::ALL {
        if !declared.contains(&permission) {
            continue;
        }
        for role in Role::ALL {
            if !spec.roles.contains(&role) || !permission_allows_role(permission, role) {
                continue;
            }
            let platforms: Vec<Platform> = Platform::ALL
                .iter()
                .copied()
                .filter(|platform| {
                    permission_platform_cell(permission, *platform)
                        && spec.platforms_for(role).contains(platform)
                })
                .collect();
            if platforms.is_empty() {
                continue;
            }
            grants.push(PermissionGrant {
                permission,
                platforms,
                roles: vec![role],
            });
        }
    }
    grants
}

/// Returns the PRD-2 appendix C extension_id for the 18 advertised modules.
///
/// Non-advertised modules and tombstones return `None`; tombstones use
/// [`tombstone_extension_id`].
pub fn extension_id(id: &str) -> Option<u16> {
    protocol_spec(id).map(|spec| spec.extension_id)
}

/// Returns whether the catalog entry has a protocol declaration (advertised).
pub fn is_advertised(id: &str) -> bool {
    extension_id(id).is_some()
}

/// Returns the PRD-2 appendix C tombstone extension_id for the 14 tombstones.
pub fn tombstone_extension_id(id: &str) -> Option<u16> {
    match id {
        "session.view-only" => Some(13),
        "session.device-action" => Some(14),
        "session.host-mute" => Some(15),
        "console.web" => Some(17),
        "console.tv" => Some(18),
        "devices.address-book" => Some(19),
        "system.update" => Some(20),
        "account.fleet" => Some(1000),
        "policy.org" => Some(1001),
        "audit.collect" => Some(1002),
        "automation.cli" => Some(1004),
        "automation.mcp" => Some(1005),
        "relay.managed" => Some(1010),
        "agent.headless" => Some(1011),
        _ => None,
    }
}

/// Returns whether `id` is one of the 14 catalog tombstones.
pub fn is_tombstone(id: &str) -> bool {
    tombstone_extension_id(id).is_some()
}

fn legacy_protocol(extension_id: u16) -> ProtocolSpec {
    ProtocolSpec {
        extension_id,
        wire_min: 1,
        wire_max: 1,
        wire_security_floor: 1,
        lanes: Vec::new(),
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    }
}

fn envelope_protocol(
    extension_id: u16,
    lanes: &[Lane],
    max_frame_bytes: u32,
    queue_bytes: u32,
    drop_policy: DropPolicy,
    max_subsessions: u8,
) -> ProtocolSpec {
    ProtocolSpec {
        extension_id,
        wire_min: 1,
        wire_max: 1,
        wire_security_floor: 1,
        lanes: lanes.to_vec(),
        max_frame_bytes,
        queue_bytes,
        drop_policy,
        max_subsessions,
    }
}

/// Returns the frozen protocol declaration for the 18 advertised modules.
///
/// Existing-variant modules declare zero envelope numbers with empty lanes;
/// the five envelope modules use PRD-2 appendix G values.
pub fn protocol_spec(id: &str) -> Option<ProtocolSpec> {
    let spec = match id {
        "media.audio" => legacy_protocol(1),
        "media.mic" => legacy_protocol(2),
        "media.camera" => legacy_protocol(3),
        "input.gamepad" => legacy_protocol(4),
        "display.virtual" => legacy_protocol(5),
        "display.privacy" => legacy_protocol(6),
        "display.extension" => legacy_protocol(7),
        "app.remote" => legacy_protocol(8),
        "session.annotation" => legacy_protocol(9),
        "clipboard.text-image" => legacy_protocol(10),
        "clipboard.files" => legacy_protocol(11),
        "terminal" => legacy_protocol(12),
        "session.direct" => legacy_protocol(16),
        "files.manager" => envelope_protocol(
            1003,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            8_388_608,
            DropPolicy::Never,
            4,
        ),
        "net.port-forward" => envelope_protocol(
            1006,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            4_194_304,
            DropPolicy::Never,
            16,
        ),
        "session.recording" => envelope_protocol(
            1007,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            8_388_608,
            DropPolicy::Never,
            2,
        ),
        "ops.wall" => envelope_protocol(
            1008,
            &[Lane::Control],
            65_536,
            262_144,
            DropPolicy::Never,
            1,
        ),
        "ops.power" => {
            envelope_protocol(1009, &[Lane::Control], 65_536, 65_536, DropPolicy::Never, 1)
        }
        _ => return None,
    };
    Some(spec)
}

/// Returns the frozen protocol specification for a test-build synthetic module
/// (`extension_id` 60000..=60002, PRD-2 appendix G).
pub fn synthetic_protocol_spec(extension_id: u16) -> Option<ProtocolSpec> {
    match extension_id {
        60_000 => Some(envelope_protocol(
            60_000,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            1_048_576,
            DropPolicy::Never,
            4,
        )),
        60_001 => Some(envelope_protocol(
            60_001,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            1_048_576,
            DropPolicy::DropOldest,
            4,
        )),
        60_002 => Some(envelope_protocol(
            60_002,
            &[Lane::Control, Lane::Bulk],
            2_097_152,
            1_048_576,
            DropPolicy::CoalesceLatest,
            4,
        )),
        _ => None,
    }
}

/// Returns the expected `coalesce_key` for a test-build synthetic extension:
/// outer `Some` means the extension is synthetic; inner `Some` is the required
/// key (`synthetic-coalesce` for 60002 only).
pub fn synthetic_coalesce_key(extension_id: u16) -> Option<Option<&'static str>> {
    match extension_id {
        60_000 | 60_001 => Some(None),
        60_002 => Some(Some("synthetic-coalesce")),
        _ => None,
    }
}

fn advertised(host: &[&str], controller: &[&str]) -> AdvertisedActions {
    AdvertisedActions {
        host: host.iter().map(|name| (*name).to_owned()).collect(),
        controller: controller.iter().map(|name| (*name).to_owned()).collect(),
    }
}

/// Returns the PRD-2 appendix I action arrays for the 18 advertised modules.
pub fn advertised_actions(id: &str) -> Option<AdvertisedActions> {
    let actions = match id {
        "terminal" => advertised(&["open-shell", "send-input", "resize"], &["", "", ""]),
        "media.mic" => advertised(&["receive", ""], &["", "send"]),
        "media.camera" => advertised(&["send", ""], &["", "receive"]),
        "clipboard.text-image" | "clipboard.files" => {
            advertised(&["read", "write"], &["read", "write"])
        }
        "app.remote" => advertised(&["launch", "terminate"], &["", ""]),
        "display.virtual" => advertised(&["create", "remove"], &["", ""]),
        "input.gamepad" => advertised(&["input", ""], &["", "rumble"]),
        "media.audio" => advertised(&["", "send"], &["play", ""]),
        "display.privacy" => advertised(&["apply", "release"], &["", ""]),
        "display.extension" => advertised(&["connect", "release"], &["", ""]),
        "session.annotation" => advertised(&["draw", "erase"], &["draw", "erase"]),
        "session.direct" => advertised(&["direct", "relay"], &["direct", "relay"]),
        "files.manager" => advertised(&["list", "transfer", "delete"], &["", "", ""]),
        "net.port-forward" => advertised(&["open", "close"], &["", ""]),
        "session.recording" => advertised(&["start", "stop"], &["start", "stop"]),
        "ops.wall" => advertised(&["", ""], &["view", "control"]),
        "ops.power" => advertised(&["restart", "shutdown", "sleep"], &["", "", ""]),
        _ => return None,
    };
    Some(actions)
}

/// Returns the default `advertise_priority` used by the frozen seed: `1` for
/// advertised modules, `0` for non-advertised modules and tombstones.
pub fn advertise_priority(id: &str) -> u8 {
    if is_advertised(id) { 1 } else { 0 }
}

/// Returns the frozen settings schema for `id`, if the module declares one.
///
/// This lightweight lookup is used by the M1 policy validator so it does not
/// need to link the full generated module registry (which includes action
/// strings needed only by build-name exclusion checks).
pub fn settings_schema(id: &str) -> Option<SettingsSchema> {
    use super::types::{SettingKey, SettingKind, SettingsSchema};
    match id {
        "core.link" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "server".to_owned(),
                    kind: SettingKind::String { max_bytes: 256 },
                },
                SettingKey {
                    key: "server_fp".to_owned(),
                    kind: SettingKind::String { max_bytes: 256 },
                },
            ],
        }),
        "core.host" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "lock_on_end".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "core.controller" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "software_cursor".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "core.capture-encode" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "hw_encoder".to_owned(),
                    kind: SettingKind::Enum(vec![
                        "auto".to_owned(),
                        "vaapi".to_owned(),
                        "nvenc".to_owned(),
                        "software".to_owned(),
                    ]),
                },
                SettingKey {
                    key: "vaapi_device".to_owned(),
                    kind: SettingKind::String { max_bytes: 256 },
                },
            ],
        }),
        "core.ui-shell" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "language".to_owned(),
                    kind: SettingKind::Enum(vec!["zh".to_owned(), "en".to_owned()]),
                },
                SettingKey {
                    key: "theme".to_owned(),
                    kind: SettingKind::Enum(vec![
                        "system".to_owned(),
                        "light".to_owned(),
                        "dark".to_owned(),
                    ]),
                },
            ],
        }),
        "usb.dock" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "usb_keyboard_mouse".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "media.audio" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "play_remote_sound".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "display.virtual" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "virtual_display_gpu".to_owned(),
                kind: SettingKind::String { max_bytes: 256 },
            }],
        }),
        "display.privacy" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "privacy_mode".to_owned(),
                    kind: SettingKind::Bool,
                },
                SettingKey {
                    key: "privacy_on_start".to_owned(),
                    kind: SettingKind::Bool,
                },
                SettingKey {
                    key: "privacy_saver".to_owned(),
                    kind: SettingKind::Bool,
                },
                SettingKey {
                    key: "privacy_saver_usb".to_owned(),
                    kind: SettingKind::Bool,
                },
            ],
        }),
        "terminal" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "remote_terminal".to_owned(),
                    kind: SettingKind::Bool,
                },
                SettingKey {
                    key: "terminal_shell".to_owned(),
                    kind: SettingKind::String { max_bytes: 256 },
                },
            ],
        }),
        "session.view-only" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "host_view_only".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "system.update" => Some(SettingsSchema {
            keys: vec![
                SettingKey {
                    key: "check_updates".to_owned(),
                    kind: SettingKind::Bool,
                },
                SettingKey {
                    key: "update_channel".to_owned(),
                    kind: SettingKind::Enum(vec!["stable".to_owned(), "prerelease".to_owned()]),
                },
                SettingKey {
                    key: "update_proxy".to_owned(),
                    kind: SettingKind::String { max_bytes: 256 },
                },
            ],
        }),
        "system.autostart" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "autostart".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "system.awdl" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "pause_awdl".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "system.power" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "prevent_sleep".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        "platform.capture-backends" => Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "wayland_mode".to_owned(),
                kind: SettingKind::Enum(vec![
                    "portal".to_owned(),
                    "remember".to_owned(),
                    "wlr".to_owned(),
                ]),
            }],
        }),
        _ => None,
    }
}
