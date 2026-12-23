//! Five-layer decision boundary.
//!
//! The decision result type (`Deny`, `Pending`, `Allow`), `ApprovalRequest`
//! and per-layer inputs are owned by M0-02. The pure five-layer decision
//! engine lands in M0-07, and the input assembly adapter lands in M0-24.
