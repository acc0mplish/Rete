//! M2 shared-data consumer contracts (PRD-1 section 7 consumer table).
//!
//! PRD-1 assigns shared data first to `core.identity` pairing in M1 and to the
//! M2 consumers `devices.address-book` (address book) and `core.controller`
//! (layout). This module owns the M2 consumer declarations, resolves the record
//! version each shared datum relies on, and rejects declarations that drift
//! from the consumer table. The M1 pairing boundary is left untouched: a
//! `core.identity` declaration of `pairing` is allowed and does not participate
//! in the M2 contract.
//!
//! Versions are read from the existing frozen `shared_fields` declarations
//! rather than invented:
//!
//! * `address-book` uses the `device` record version declared by
//!   `devices.address-book` (`shared_fields[record = "device"]`);
//! * `layout` uses the `virtual_layout` field version declared by
//!   `display.virtual` (`shared_fields[field = "virtual_layout"]`).

use std::fmt;

use crate::manifest::{ModuleId, ModuleManifest};

/// Where a shared datum's record version is declared in the frozen manifests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SharedDataVersionSource {
    /// Version of a shared record declared by the consumer module itself.
    DeclaredRecord {
        /// Shared record name.
        record: &'static str,
    },
    /// Version of one shared field declared by an owning module.
    DeclaredField {
        /// Module that declares the field ownership.
        owner: &'static str,
        /// Shared field name.
        field: &'static str,
    },
}

/// One M2 shared-data consumer contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SharedDataContract {
    /// Shared data identifier (`SharedDataId` value).
    pub id: &'static str,
    /// Module that consumes the shared data in M2.
    pub consumer: &'static str,
    /// Source of the record version.
    pub version_source: SharedDataVersionSource,
}

/// Frozen M2 shared-data consumers from PRD-1 section 7.
pub const M2_SHARED_DATA_CONSUMERS: [SharedDataContract; 2] = [
    SharedDataContract {
        id: "address-book",
        consumer: "devices.address-book",
        version_source: SharedDataVersionSource::DeclaredRecord { record: "device" },
    },
    SharedDataContract {
        id: "layout",
        consumer: "core.controller",
        version_source: SharedDataVersionSource::DeclaredField {
            owner: "display.virtual",
            field: "virtual_layout",
        },
    },
];

/// A resolved M2 shared-data consumer and its record version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedSharedData {
    /// Shared data identifier.
    pub id: String,
    /// Consuming module.
    pub consumer: ModuleId,
    /// Shared record version.
    pub version: u32,
}

/// Compatibility between a stored shared-data revision and the declared one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SharedDataVersionStatus {
    /// Stored revision matches the declared record version.
    Current,
    /// Data must be migrated from the stored revision to the declared version.
    MigrationRequired {
        /// Stored revision.
        from: u32,
        /// Declared revision.
        to: u32,
    },
    /// Stored data is newer than the running manifest; apply the module
    /// downgrade policy before consuming it.
    Downgrade {
        /// Stored revision.
        from: u32,
        /// Declared revision.
        to: u32,
    },
}

/// Compares a stored shared-data revision with a resolved declared version.
///
/// This is the pure version/migration contract for the M2 shared-data
/// consumers; storage and execution stay in the host adapter.
pub const fn shared_data_version_status(
    resolved: &ResolvedSharedData,
    stored_version: u32,
) -> SharedDataVersionStatus {
    if stored_version == resolved.version {
        SharedDataVersionStatus::Current
    } else if stored_version < resolved.version {
        SharedDataVersionStatus::MigrationRequired {
            from: stored_version,
            to: resolved.version,
        }
    } else {
        SharedDataVersionStatus::Downgrade {
            from: stored_version,
            to: resolved.version,
        }
    }
}

/// Error validating M2 shared-data declarations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SharedDataError {
    /// The consumer module exists but does not declare the shared data id.
    MissingConsumer {
        /// Shared data identifier.
        id: &'static str,
        /// Expected consumer module.
        module: &'static str,
    },
    /// A module other than the assigned consumer declares the shared data id.
    UnexpectedConsumer {
        /// Shared data identifier.
        id: String,
        /// Module that declared it.
        module: ModuleId,
    },
    /// A module declares the same shared data id more than once.
    DuplicateDeclaration {
        /// Shared data identifier.
        id: String,
        /// Module that repeated it.
        module: ModuleId,
    },
    /// The version source is missing or malformed.
    MissingVersionSource {
        /// Shared data identifier.
        id: &'static str,
        /// Human-readable detail.
        detail: String,
    },
    /// Two declarations of the same record or field disagree on version.
    InconsistentVersion {
        /// Shared data identifier.
        id: &'static str,
        /// First version seen.
        first: u32,
        /// Conflicting version.
        other: u32,
    },
}

impl fmt::Display for SharedDataError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SharedDataError::MissingConsumer { id, module } => {
                write!(f, "consumer {module} does not declare shared_data {id:?}")
            }
            SharedDataError::UnexpectedConsumer { id, module } => {
                write!(
                    f,
                    "module {module} is not the M2 consumer of shared_data {id:?}"
                )
            }
            SharedDataError::DuplicateDeclaration { id, module } => {
                write!(
                    f,
                    "module {module} declares shared_data {id:?} more than once"
                )
            }
            SharedDataError::MissingVersionSource { id, detail } => {
                write!(f, "shared_data {id:?} has no version source: {detail}")
            }
            SharedDataError::InconsistentVersion { id, first, other } => {
                write!(f, "shared_data {id:?} version mismatch: {first} vs {other}")
            }
        }
    }
}

impl std::error::Error for SharedDataError {}

fn find_manifest<'a>(manifests: &'a [ModuleManifest], module: &str) -> Option<&'a ModuleManifest> {
    manifests
        .iter()
        .find(|manifest| manifest.id.as_str() == module)
}

fn ensure_single_declaration(
    manifest: &ModuleManifest,
    contract: &SharedDataContract,
) -> Result<(), SharedDataError> {
    let count = manifest
        .shared_data
        .iter()
        .filter(|shared| shared.as_str() == contract.id)
        .count();
    if count == 0 {
        return Err(SharedDataError::MissingConsumer {
            id: contract.id,
            module: contract.consumer,
        });
    }
    if count > 1 {
        return Err(SharedDataError::DuplicateDeclaration {
            id: contract.id.to_owned(),
            module: manifest.id.clone(),
        });
    }
    Ok(())
}

fn resolve_version(
    contract: &SharedDataContract,
    manifests: &[ModuleManifest],
) -> Result<u32, SharedDataError> {
    match contract.version_source {
        SharedDataVersionSource::DeclaredRecord { record } => {
            let consumer = find_manifest(manifests, contract.consumer).ok_or_else(|| {
                SharedDataError::MissingVersionSource {
                    id: contract.id,
                    detail: format!("consumer manifest {} is missing", contract.consumer),
                }
            })?;
            let mut version: Option<u32> = None;
            for field in consumer
                .shared_fields
                .iter()
                .filter(|field| field.record == record)
            {
                match version {
                    None => version = Some(field.version),
                    Some(first) if first != field.version => {
                        return Err(SharedDataError::InconsistentVersion {
                            id: contract.id,
                            first,
                            other: field.version,
                        });
                    }
                    Some(_) => {}
                }
            }
            version.ok_or_else(|| SharedDataError::MissingVersionSource {
                id: contract.id,
                detail: format!(
                    "{} declares no shared_fields for record {record:?}",
                    contract.consumer
                ),
            })
        }
        SharedDataVersionSource::DeclaredField { owner, field } => {
            let owner_manifest = find_manifest(manifests, owner).ok_or_else(|| {
                SharedDataError::MissingVersionSource {
                    id: contract.id,
                    detail: format!("owner manifest {owner} is missing"),
                }
            })?;
            let mut version: Option<u32> = None;
            for entry in owner_manifest
                .shared_fields
                .iter()
                .filter(|entry| entry.field == field)
            {
                match version {
                    None => version = Some(entry.version),
                    Some(first) if first != entry.version => {
                        return Err(SharedDataError::InconsistentVersion {
                            id: contract.id,
                            first,
                            other: entry.version,
                        });
                    }
                    Some(_) => {}
                }
            }
            version.ok_or_else(|| SharedDataError::MissingVersionSource {
                id: contract.id,
                detail: format!("{owner} declares no shared field {field:?}"),
            })
        }
    }
}

/// Validates the M2 shared-data consumers against `manifests` and resolves
/// their record versions.
///
/// Every M2 shared-data id must be declared exactly once by its assigned
/// consumer and by no other module. Version sources must exist and agree.
pub fn resolve_m2_consumers(
    manifests: &[ModuleManifest],
) -> Result<Vec<ResolvedSharedData>, SharedDataError> {
    // Reject duplicate declarations anywhere first so the per-contract checks
    // see a canonical list.
    for manifest in manifests {
        for (index, shared) in manifest.shared_data.iter().enumerate() {
            if manifest.shared_data[..index]
                .iter()
                .any(|earlier| earlier == shared)
            {
                return Err(SharedDataError::DuplicateDeclaration {
                    id: shared.as_str().to_owned(),
                    module: manifest.id.clone(),
                });
            }
        }
    }

    let mut resolved = Vec::with_capacity(M2_SHARED_DATA_CONSUMERS.len());
    for contract in &M2_SHARED_DATA_CONSUMERS {
        let consumer = find_manifest(manifests, contract.consumer).ok_or(
            SharedDataError::MissingVersionSource {
                id: contract.id,
                detail: format!("consumer manifest {} is missing", contract.consumer),
            },
        )?;
        ensure_single_declaration(consumer, contract)?;
        for manifest in manifests {
            if manifest.id != consumer.id
                && manifest
                    .shared_data
                    .iter()
                    .any(|shared| shared.as_str() == contract.id)
            {
                return Err(SharedDataError::UnexpectedConsumer {
                    id: contract.id.to_owned(),
                    module: manifest.id.clone(),
                });
            }
        }
        let version = resolve_version(contract, manifests)?;
        resolved.push(ResolvedSharedData {
            id: contract.id.to_owned(),
            consumer: consumer.id.clone(),
            version,
        });
    }
    Ok(resolved)
}
