//! Closed audit tag vocabularies for the desktop vault policy (#115).
//!
//! Every caller-supplied audit label is mapped onto a fixed enum before it is
//! emitted, so logs stay bounded and can never carry paths, identifiers or
//! secrets. Unrecognised inputs collapse to `Other`.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ProviderTag {
    OnePassword,
    Bitwarden,
    Other,
}

impl ProviderTag {
    pub(super) fn from_input(value: &str) -> Self {
        match value {
            "onePassword" => Self::OnePassword,
            "bitwarden" => Self::Bitwarden,
            _ => Self::Other,
        }
    }

    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::OnePassword => "onePassword",
            Self::Bitwarden => "bitwarden",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ActionTag {
    Policy,
    Settings,
    Store,
    Lookup,
    Pair,
    Initiate,
    Confirm,
    Use,
    Test,
    Cancel,
    Connect,
    Fetch,
    Clear,
    Reset,
    Other,
}

impl ActionTag {
    pub(super) fn from_input(value: &str) -> Self {
        match value {
            "policy" | "status" => Self::Policy,
            "settings" => Self::Settings,
            "store" | "save" | "stored" | "saved" => Self::Store,
            "lookup" | "load" | "loaded" | "read" => Self::Lookup,
            "pair" | "pairing" => Self::Pair,
            "initiate" | "begin" => Self::Initiate,
            "confirm" | "approve" => Self::Confirm,
            "use" => Self::Use,
            "test" => Self::Test,
            "cancel" => Self::Cancel,
            "connect" => Self::Connect,
            "fetch" => Self::Fetch,
            "clear" | "delete" | "remove" => Self::Clear,
            "reset" => Self::Reset,
            _ => Self::Other,
        }
    }

    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Policy => "policy",
            Self::Settings => "settings",
            Self::Store => "store",
            Self::Lookup => "lookup",
            Self::Pair => "pair",
            Self::Initiate => "initiate",
            Self::Confirm => "confirm",
            Self::Use => "use",
            Self::Test => "test",
            Self::Cancel => "cancel",
            Self::Connect => "connect",
            Self::Fetch => "fetch",
            Self::Clear => "clear",
            Self::Reset => "reset",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum OutcomeTag {
    Ok,
    Allowed,
    Denied,
    Missing,
    Invalid,
    Unreadable,
    Unavailable,
    Error,
    Failed,
    Cancelled,
    Rejected,
    Unpaired,
    Mismatch,
    Timeout,
    Refused,
    Other,
}

impl OutcomeTag {
    pub(super) fn from_input(value: &str) -> Self {
        match value {
            "ok" | "success" | "saved" | "stored" | "paired" | "confirmed" | "initiated" => {
                Self::Ok
            }
            "allowed" => Self::Allowed,
            "denied" => Self::Denied,
            "missing" | "not_found" => Self::Missing,
            "invalid" | "unsupported" => Self::Invalid,
            "unreadable" => Self::Unreadable,
            "unavailable" | "locked" => Self::Unavailable,
            "error" => Self::Error,
            "failed" | "failure" => Self::Failed,
            "cancelled" | "canceled" => Self::Cancelled,
            "rejected" => Self::Rejected,
            "unpaired" | "not_paired" => Self::Unpaired,
            "mismatch" => Self::Mismatch,
            "timeout" => Self::Timeout,
            "refused" => Self::Refused,
            _ => Self::Other,
        }
    }

    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Allowed => "allowed",
            Self::Denied => "denied",
            Self::Missing => "missing",
            Self::Invalid => "invalid",
            Self::Unreadable => "unreadable",
            Self::Unavailable => "unavailable",
            Self::Error => "error",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Rejected => "rejected",
            Self::Unpaired => "unpaired",
            Self::Mismatch => "mismatch",
            Self::Timeout => "timeout",
            Self::Refused => "refused",
            Self::Other => "other",
        }
    }
}
