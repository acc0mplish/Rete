#[test]
fn unrelated_live_revision_survives_pending_migration_recovery() {
    let temp = TempDir::new("recovery-unrelated-live");
    let loader = ModuleLoader::new(temp.path());
    let manifest = bumped_manifest(2, 0);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"live-rev1").unwrap();
    write_state(&dir, ModuleVersions::new(1, 0));

    let backup = loader.migration_backup_path(&manifest.id);
    fs::create_dir_all(&backup).unwrap();
    fs::write(backup.join("data.bin"), b"snapshot-data").unwrap();
    write_state(&backup, ModuleVersions::ZERO);
    write_pending_migration(
        &loader.pending_migration_path(&manifest.id),
        &PendingMigration {
            from: ModuleVersions::ZERO.into(),
            to: ModuleVersions::new(2, 0).into(),
        },
    )
    .unwrap();

    let outcome =
        loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "unrelated live revision must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(
        read_versions(&dir).unwrap(),
        Some(ModuleVersions::new(1, 0))
    );
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"live-rev1");
    assert!(loader.pending_migration_path(&manifest.id).exists());
    assert_eq!(read_versions(&backup).unwrap(), Some(ModuleVersions::ZERO));
    assert_eq!(
        fs::read(backup.join("data.bin")).unwrap(),
        b"snapshot-data"
    );
}

#[test]
fn keep_days_marker_survives_interrupted_migration_recovery_and_restart() {
    let temp = TempDir::new("recovery-keep-days");
    let loader = ModuleLoader::new(temp.path());
    let mut manifest = bumped_manifest(1, 0);
    manifest.data_retention = DataRetention::KeepDays(7);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"precious").unwrap();
    write_state(&dir, ModuleVersions::ZERO);

    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        loader.load_module(
            &manifest,
            true,
            DowngradePolicy::ReadOnly,
            &CrashingExecutor,
        )
    }));
    assert!(crashed.is_err());
    let deadline = 1_000 + 7 * rete_module::retention::SECONDS_PER_DAY;
    assert_eq!(
        loader.disable_module_at(&manifest, 1_000).unwrap(),
        RetentionOutcome::KeepUntil {
            days: 7,
            deadline,
        }
    );

    let next = ModuleLoader::new(temp.path());
    let outcome = next.load_module(
        &manifest,
        true,
        DowngradePolicy::ReadOnly,
        &AssertRestoredExecutor,
    );
    assert!(matches!(
        outcome.status,
        ModuleLoadStatus::Migrated { .. }
    ));
    let marker: RetentionMarker =
        serde_json::from_slice(&fs::read(dir.join(RETENTION_FILE)).unwrap()).unwrap();
    assert_eq!(
        marker,
        RetentionMarker {
            disabled_at: 1_000,
            delete_after: deadline,
        }
    );

    let restarted = ModuleLoader::new(temp.path());
    let outcome = restarted.load_module(
        &manifest,
        true,
        DowngradePolicy::ReadOnly,
        &PanicExecutor,
    );
    assert_eq!(
        outcome.status,
        ModuleLoadStatus::Current {
            versions: ModuleVersions::new(1, 0),
        }
    );
    let marker_after: RetentionMarker =
        serde_json::from_slice(&fs::read(dir.join(RETENTION_FILE)).unwrap()).unwrap();
    assert_eq!(marker_after, marker);
}

#[cfg(unix)]
#[test]
fn pending_temp_symlink_cannot_overwrite_outside_file_and_fails_closed() {
    let temp = TempDir::new("recovery-pending-tmp-symlink");
    let loader = ModuleLoader::new(temp.path());
    let manifest = bumped_manifest(1, 0);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"precious").unwrap();
    write_state(&dir, ModuleVersions::ZERO);

    let victim = temp.path().join("victim.txt");
    fs::write(&victim, b"outside-file").unwrap();
    let state_dir = loader.migration_state_dir(&manifest.id);
    fs::create_dir_all(&state_dir).unwrap();
    std::os::unix::fs::symlink(&victim, state_dir.join(PENDING_TMP_FILE)).unwrap();

    let outcome =
        loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "pending temp symlink must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(fs::read(&victim).unwrap(), b"outside-file");
    assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
    assert!(!dir.join("migrated").exists());
}

struct LockContendingExecutor<'a> {
    root: &'a Path,
}

impl MigrationExecutor for LockContendingExecutor<'_> {
    fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
        let contender = ModuleLoader::new(self.root);
        let inner = contender.load_module(
            request.manifest,
            true,
            DowngradePolicy::ReadOnly,
            &SuccessExecutor,
        );
        if !inner.status.temporarily_unavailable() {
            return Err(format!(
                "contending load was not denied while the migration lock was held: {:?}",
                inner.status
            ));
        }
        if contender.delete_module_data(request.manifest).is_ok() {
            return Err("contending delete was not denied while the migration lock was held".to_owned());
        }
        let dir = contender
            .module_dir(&request.manifest.id)
            .map_err(|error| format!("module directory: {error}"))?;
        if fs::read(dir.join("data.bin")).map_err(|error| error.to_string())? != b"precious" {
            return Err("contending load changed live module data".to_owned());
        }
        if read_versions(&dir)? != Some(ModuleVersions::ZERO) {
            return Err("contending load changed live module state".to_owned());
        }
        let backup = contender.migration_backup_path(&request.manifest.id);
        if read_versions(&backup)? != Some(ModuleVersions::ZERO) {
            return Err("contending operation changed the migration snapshot".to_owned());
        }
        if fs::read(backup.join("data.bin")).map_err(|error| error.to_string())? != b"precious" {
            return Err("contending operation changed migration snapshot data".to_owned());
        }
        let pending = read_pending_migration(&contender.pending_migration_path(&request.manifest.id))?;
        if pending
            != Some(PendingMigration {
                from: ModuleVersions::ZERO.into(),
                to: ModuleVersions::new(1, 0).into(),
            })
        {
            return Err("contending operation changed the pending migration marker".to_owned());
        }
        fs::write(request.module_dir.join("migrated"), b"ok")
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

#[test]
fn contending_loader_is_denied_while_migration_lock_is_held() {
    let temp = TempDir::new("recovery-migration-lock");
    let loader = ModuleLoader::new(temp.path());
    let manifest = bumped_manifest(1, 0);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"precious").unwrap();
    write_state(&dir, ModuleVersions::ZERO);

    let executor = LockContendingExecutor { root: temp.path() };
    let outcome = loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &executor);
    assert_eq!(
        outcome.status,
        ModuleLoadStatus::Migrated {
            from: ModuleVersions::ZERO,
            to: ModuleVersions::new(1, 0),
            path: "client/src-tauri/src/host/module_loader.rs".to_owned(),
        }
    );
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
    assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
    assert_eq!(
        read_versions(&dir).unwrap(),
        Some(ModuleVersions::new(1, 0))
    );
    assert!(!loader.migration_backup_path(&manifest.id).exists());
    assert!(!loader.pending_migration_path(&manifest.id).exists());
}

fn crashed_migration(temp: &TempDir, manifest: &ModuleManifest) -> (ModuleLoader, PathBuf) {
    let loader = ModuleLoader::new(temp.path());
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"precious").unwrap();
    write_state(&dir, ModuleVersions::ZERO);
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        loader.load_module(
            manifest,
            true,
            DowngradePolicy::ReadOnly,
            &CrashingExecutor,
        )
    }));
    assert!(crashed.is_err());
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");
    assert!(dir.join("partial").exists());
    assert!(loader.pending_migration_path(&manifest.id).exists());
    assert!(loader.migration_backup_path(&manifest.id).exists());
    (loader, dir)
}

fn write_deletion_intent(temp: &TempDir, manifest: &ModuleManifest) -> PathBuf {
    let intent = temp.path().join(".deleting").join(manifest.id.as_str());
    fs::create_dir_all(intent.parent().unwrap()).unwrap();
    fs::create_dir(&intent).unwrap();
    intent
}

#[test]
fn interrupted_deletion_with_partial_live_data_does_not_resurrect_snapshot() {
    let temp = TempDir::new("delete-intent-partial-live");
    let manifest = bumped_manifest(1, 0);
    let (loader, dir) = crashed_migration(&temp, &manifest);
    let backup = loader.migration_backup_path(&manifest.id);
    let pending = loader.pending_migration_path(&manifest.id);
    let intent = write_deletion_intent(&temp, &manifest);
    fs::remove_file(&pending).unwrap();
    assert!(backup.exists());
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert_eq!(
        outcome.status,
        ModuleLoadStatus::Initialized {
            versions: ModuleVersions::new(1, 0),
        },
        "pending deletion must complete before migration recovery"
    );
    assert!(!dir.join("data.bin").exists());
    assert!(!dir.join("partial").exists());
    assert!(!backup.exists());
    assert!(!pending.exists());
    assert!(!intent.exists());
}

#[test]
fn interrupted_deletion_with_absent_live_removes_backup_pending_and_intent() {
    let temp = TempDir::new("delete-intent-absent-live");
    let manifest = bumped_manifest(1, 0);
    let (loader, dir) = crashed_migration(&temp, &manifest);
    let backup = loader.migration_backup_path(&manifest.id);
    let pending = loader.pending_migration_path(&manifest.id);
    fs::remove_dir_all(&dir).unwrap();
    let intent = write_deletion_intent(&temp, &manifest);
    assert!(backup.exists());
    assert!(pending.exists());

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert_eq!(
        outcome.status,
        ModuleLoadStatus::Initialized {
            versions: ModuleVersions::new(1, 0),
        },
        "pending deletion must drop recovery state instead of restoring it"
    );
    assert!(!dir.join("data.bin").exists());
    assert!(!dir.join("partial").exists());
    assert!(!backup.exists());
    assert!(!pending.exists());
    assert!(!next.migration_state_dir(&manifest.id).exists());
    assert!(!intent.exists());
}

#[test]
fn nonempty_deletion_intent_fails_closed_and_preserves_live_files() {
    let temp = TempDir::new("delete-intent-nonempty");
    let loader = ModuleLoader::new(temp.path());
    let manifest = bumped_manifest(1, 0);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"live-data").unwrap();
    write_state(&dir, ModuleVersions::new(1, 0));
    let intent = write_deletion_intent(&temp, &manifest);
    fs::write(intent.join("unexpected"), b"not-empty").unwrap();

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "nonempty deletion intent must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"live-data");
    assert_eq!(
        read_versions(&dir).unwrap(),
        Some(ModuleVersions::new(1, 0))
    );
    assert_eq!(fs::read(intent.join("unexpected")).unwrap(), b"not-empty");
    assert!(intent.is_dir());
}

#[cfg(unix)]
#[test]
fn symlinked_deletion_intent_fails_closed_and_preserves_live_data_and_target() {
    let temp = TempDir::new("delete-intent-symlink");
    let loader = ModuleLoader::new(temp.path());
    let manifest = bumped_manifest(1, 0);
    let dir = loader.module_dir(&manifest.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("data.bin"), b"live-data").unwrap();
    write_state(&dir, ModuleVersions::new(1, 0));

    let target = temp.path().join("deletion-intent-target");
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("sentinel"), b"outside").unwrap();
    let intent = temp.path().join(".deleting").join(manifest.id.as_str());
    fs::create_dir_all(intent.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&target, &intent).unwrap();

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "symlinked deletion intent must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"live-data");
    assert_eq!(
        read_versions(&dir).unwrap(),
        Some(ModuleVersions::new(1, 0))
    );
    assert_eq!(fs::read(target.join("sentinel")).unwrap(), b"outside");
    assert!(fs::symlink_metadata(&intent).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_link(&intent).unwrap(), target);
}

#[cfg(unix)]
#[test]
fn symlinked_live_state_fails_closed_with_pending_migration() {
    let temp = TempDir::new("recovery-live-state-symlink");
    let manifest = bumped_manifest(1, 0);
    let (loader, dir) = crashed_migration(&temp, &manifest);
    let backup = loader.migration_backup_path(&manifest.id);
    let pending = loader.pending_migration_path(&manifest.id);

    let external = temp.path().join("external-state.json");
    let external_bytes =
        serde_json::to_vec_pretty(&StoredVersions::from(ModuleVersions::new(1, 0))).unwrap();
    fs::write(&external, &external_bytes).unwrap();
    let state = dir.join(STATE_FILE);
    fs::remove_file(&state).unwrap();
    std::os::unix::fs::symlink(&external, &state).unwrap();

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "symlinked live state must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(fs::read(&external).unwrap(), external_bytes);
    assert_eq!(read_versions(&backup).unwrap(), Some(ModuleVersions::ZERO));
    assert_eq!(fs::read(backup.join("data.bin")).unwrap(), b"precious");
    assert!(pending.exists());
    assert!(backup.exists());
    assert!(fs::symlink_metadata(&state).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_link(&state).unwrap(), external);
    assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");
    assert!(dir.join(STATE_TMP_FILE).exists());
}

#[cfg(unix)]
#[test]
fn symlinked_live_directory_fails_closed_with_pending_migration() {
    let temp = TempDir::new("recovery-live-dir-symlink");
    let manifest = bumped_manifest(1, 0);
    let (loader, dir) = crashed_migration(&temp, &manifest);
    let backup = loader.migration_backup_path(&manifest.id);
    let pending = loader.pending_migration_path(&manifest.id);

    let external = temp.path().join("external-live");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("data.bin"), b"outside-live").unwrap();
    fs::write(external.join("sentinel"), b"outside").unwrap();
    write_state(&external, ModuleVersions::new(1, 0));
    let external_state = fs::read(external.join(STATE_FILE)).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(&external, &dir).unwrap();

    let next = ModuleLoader::new(temp.path());
    let outcome =
        next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
    assert!(
        outcome.status.temporarily_unavailable(),
        "symlinked live directory must fail closed, got {:?}",
        outcome.status
    );
    assert_eq!(fs::read(external.join(STATE_FILE)).unwrap(), external_state);
    assert_eq!(fs::read(external.join("data.bin")).unwrap(), b"outside-live");
    assert_eq!(fs::read(external.join("sentinel")).unwrap(), b"outside");
    assert_eq!(
        read_versions(&external).unwrap(),
        Some(ModuleVersions::new(1, 0))
    );
    assert_eq!(read_versions(&backup).unwrap(), Some(ModuleVersions::ZERO));
    assert_eq!(fs::read(backup.join("data.bin")).unwrap(), b"precious");
    assert!(pending.exists());
    assert!(backup.exists());
    assert!(fs::symlink_metadata(&dir).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_link(&dir).unwrap(), external);
}
