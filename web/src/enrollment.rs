//! Organization registration trust exposed by the management console.

use serde_json::{Value, json};

pub fn trust_status() -> Value {
    // This console has no organization trust configuration or verification flow.
    // Relay certificate pins and the console HTTPS certificate are independent.
    json!({
        "pin": { "status": "not_configured", "verified": false },
        "certificate": { "status": "not_configured", "verified": false },
        "registration_allowed": false,
        "block_reason": "verified_organization_trust_required",
        "auto_registration_allowed": false,
    })
}
