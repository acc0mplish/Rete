use super::{input_preflight, sample};
use crate::host::macos::Permissions;

pub(super) fn preflight(screen: bool, accessibility: bool, post_event: bool) -> Permissions {
    sample(|| screen, || input_preflight(|| accessibility, || post_event))
}

pub(super) fn cases() -> impl Iterator<Item = [bool; 3]> {
    (0..8).map(|bits| [bits & 4 != 0, bits & 2 != 0, bits & 1 != 0])
}
