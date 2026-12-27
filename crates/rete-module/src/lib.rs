//! Pure module-system core for Rete: manifest, registry, five-layer decision,
//! reason codes, constraints and audit event types.
//!
//! This crate holds no IO and no cryptography. It never reads a policy bundle,
//! verifies a product token, parses a capability advertisement, or touches the
//! network. Those jobs belong to the adapter layer: [`adapter`] defines the
//! ports the adapters implement, and they hand already-verified inputs to the
//! pure core.
//!
//! Module boundaries (types and classification tables land in M0-02):
//!
//! * [`manifest`]: module manifest schema and validation contract.
//! * [`registry`]: compile-time registry and generated bindings contract.
//! * [`decision`]: five-layer decision engine contract.
//! * [`lifecycle`]: M1 `OnEnable`, `OnDisable` and `OnPolicyDeny` lifecycle
//!   hook dispatch against manifest declarations.
//! * [`migration`]: M2 settings/data revision migration and downgrade planning.
//! * [`retention`]: M2 `data_retention` disable and explicit-delete decisions.
//! * [`shared_data`]: M2 shared-data consumer contracts (`devices.address-book`,
//!   `core.controller`).
//! * [`assets`]: M2 asset/service lifecycle planning for profile switches.
//! * [`pending`]: Pending approval lifecycle state machine.
//! * [`reason`]: closed reason-code set contract.
//! * [`constraints`]: constraint type and merge-algebra contract.
//! * [`optional`]: existing Optional 20 registration, completeness and
//!   runtime-toggle config mapping contract (M2-02).
//! * [`audit`]: audit event type contract.
//! * [`identity`]: identity schema, registration-proof verification, group
//!   membership, pinning/revocation/clone decisions and server authentication.
//! * [`adapter`]: input adapter ports (policy, entitlement, capability).
//! * [`assembly`]: pure decision input assembly and session mode gate.
//! * [`policy`]: M1 policy bundle verification, deny application, stale
//!   retention and E-06 fixture corpus loader.
//! * [`entitlement`]: M4 `ui.branding` product token format, offline
//!   verification, 4th-layer verdict mapping, theme fallback and white-label
//!   build settings (PRD-3 section 10, PRD-rest appendix F).
//!
//! The dependency allowlist is empty; `scripts/check-deps.py` verifies that
//! `rete-module` has zero IO or cryptography dependencies.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod adapter;
pub mod advertisement;
pub mod assembly;
pub mod assets;
pub mod audit;
pub mod constraints;
pub mod decision;
pub mod entitlement;
pub mod identity;
pub mod lifecycle;
pub mod manifest;
pub mod migration;
pub mod optional;
pub mod pending;
pub mod pilot;
pub mod policy;
pub mod profile;
pub mod reason;
pub mod registry;
pub mod retention;
pub mod shared_data;
