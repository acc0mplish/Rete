use std::path::Path;

pub(super) fn append(dir: &Path, seconds: u64) -> bool {
    crate::totp::audit::append_panel_attempt(dir, seconds)
}

pub(super) fn receipt(dir: &Path, seconds: u64, confirm: &mut dyn FnMut() -> bool) -> bool {
    crate::totp::audit::append_panel_receipt(dir, seconds, confirm)
}

#[cfg(test)]
#[path = "otp_panel_audit_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "otp_panel_receipt_tests.rs"]
mod receipt_tests;
