use super::{Arc, AtomicBool, MicProtection, Ordering, Privacy, PrivacyState, watch};
pub(in crate::host::session) fn reader(
    ready: &Arc<AtomicBool>,
    required: bool,
    changes: &watch::Receiver<Privacy>,
) -> Arc<dyn Fn() -> MicProtection + Send + Sync> {
    let ready = Arc::downgrade(ready);
    let changes = changes.clone();
    Arc::new(move || {
        if !ready.upgrade().is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return MicProtection::NoControl;
        } else if !required {
            return MicProtection::Plain;
        }
        let current = changes.borrow();
        match (current.state, changes.has_changed()) {
            (PrivacyState::On, Ok(_)) => MicProtection::Protected(current.input_epoch),
            _ => MicProtection::Blocked,
        }
    })
}
