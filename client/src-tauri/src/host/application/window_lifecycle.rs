use std::future::Future;

pub(super) struct RequestOwner {
    confirmed: bool,
    owner: Option<u32>,
}

impl RequestOwner {
    pub(super) fn new(confirmed: bool, owner: Option<u32>) -> Self {
        Self { confirmed, owner }
    }

    pub(super) fn can_choose(&self, current: Option<u32>) -> bool {
        self.confirmed && self.owner == current
    }

    pub(super) fn owns(&self, current: Option<u32>) -> bool {
        self.owner.is_some() && self.can_choose(current)
    }
}

pub(super) async fn retire<T, F: Future<Output = ()>>(
    selected: Option<T>,
    revoke: impl FnOnce(&mut T),
    stop_video: impl FnOnce(T) -> F,
) {
    if let Some(mut selected) = selected {
        revoke(&mut selected);
        stop_video(selected).await;
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum VideoAction {
    Suspend,
    Update,
    Start,
}

pub(super) fn video_action(paused: bool, running: bool) -> VideoAction {
    match (paused, running) {
        (true, _) => VideoAction::Suspend,
        (false, true) => VideoAction::Update,
        (false, false) => VideoAction::Start,
    }
}

#[cfg(test)]
#[path = "window_lifecycle_tests.rs"]
mod tests;
