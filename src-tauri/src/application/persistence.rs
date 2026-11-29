use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Local, Utc};
use rusqlite::Connection;

use crate::domain::app::{ActivationPolicy, AppInfo};
use crate::domain::backup::format_backup_filename;
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::note::compute_body_hash;
use crate::domain::settings::{
    apply_settings_patch, parse_settings_yaml, serialize_settings_yaml, Settings,
    SettingsLoadStatus, SettingsPatch, SettingsSnapshot,
};
use crate::domain::ui_state::{UiState, UiStatePatchKey};
use crate::domain::watch::{QuickBarDraft, RecoverySnapshot, SelfWriteGuard};
use crate::infra::fs::{
    atomic_write_str, expand_tilde, init_app_data_dir, map_io_error, prune_backups,
};
use crate::infra::sqlite::{get_library_meta, init_sqlite, remove_sqlite_files};

/// Normalizes a filesystem path for `SelfWriteGuard` and watcher comparisons (`C8.5`).
/// Handles macOS `/var` -> `/private/var` symlinks even when the target file no longer exists.
pub fn canonicalize_watch_path(path: &Path) -> String {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon.to_string_lossy().to_string();
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            return canon_parent.join(name).to_string_lossy().to_string();
        }
    }
    path.to_string_lossy().to_string()
}

/// Computes a stable, deterministic cache key from a Vault's canonical absolute path.
pub fn vault_cache_key(vault_root: &Path) -> String {
    let canonical = canonicalize_watch_path(vault_root);
    let trimmed = if canonical.len() > 1 {
        canonical.trim_end_matches(['/', '\\'])
    } else {
        canonical.as_str()
    };
    compute_body_hash(trimmed)
}

/// Resolves the isolated SQLite `.db` path inside `cache_dir` for a given Vault root.
/// Never places SQLite files inside the Vault root directory.
pub fn resolve_vault_db_path(cache_dir: &Path, vault_root: &Path) -> PathBuf {
    cache_dir
        .join("vaults")
        .join(format!("{}.db", vault_cache_key(vault_root)))
}

fn resolve_active_db_path(cache_dir: &Path, library_root: Option<&str>) -> PathBuf {
    match library_root.map(str::trim).filter(|s| !s.is_empty()) {
        Some(root) => resolve_vault_db_path(cache_dir, Path::new(root)),
        None => cache_dir.join("index.db"),
    }
}

/// Coordinates user config persistence (`config_dir`: `settings.yaml`, `ui-state.json`, bookmarks)
/// separately from rebuildable SQLite index caches (`cache_dir`: `<vault_hash>.db`) (`C6.1`–`C6.3`).
pub struct PersistenceManager {
    config_dir: PathBuf,
    cache_dir: PathBuf,
    settings: RwLock<Settings>,
    settings_status: RwLock<SettingsLoadStatus>,
    last_valid_settings: RwLock<Option<Settings>>,
    ui_state: RwLock<UiState>,
    db: Mutex<Connection>,
    self_write_guard: Mutex<SelfWriteGuard>,
    file_write_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl PersistenceManager {
    /// Initializes `app_data_dir` with separated `config_dir` (`app_data_dir`) and `cache_dir` (`app_data_dir/cache`).
    pub fn open(app_data_dir: PathBuf) -> Result<Self, AppError> {
        let cache_dir = app_data_dir.join("cache");
        Self::open_with_dirs(app_data_dir, cache_dir)
    }

    /// Initializes persistence with explicit, separated `config_dir` and `cache_dir`.
    /// User configuration (`settings.yaml`, `ui-state.json`, bookmarks) lives in `config_dir`;
    /// rebuildable SQLite caches (`.db`/`.db-wal`/`.db-shm`) live strictly in `cache_dir`.
    pub fn open_with_dirs(config_dir: PathBuf, cache_dir: PathBuf) -> Result<Self, AppError> {
        init_app_data_dir(&config_dir)?;
        if !cache_dir.exists() {
            fs::create_dir_all(&cache_dir)
                .map_err(|e| map_io_error(e, "Failed to create cache directory"))?;
        }

        let settings_path = config_dir.join("settings.yaml");
        let (settings, settings_status, last_valid) = if settings_path.exists() {
            let raw = fs::read_to_string(&settings_path)
                .map_err(|e| map_io_error(e, "Failed to read settings.yaml"))?;
            let (parsed, status) = parse_settings_yaml(&raw, None);
            let last_valid = if status.valid {
                Some(parsed.clone())
            } else {
                None
            };
            (parsed, status, last_valid)
        } else {
            let default_settings = Settings::default();
            let yaml = serialize_settings_yaml(&default_settings)?;
            atomic_write_str(&settings_path, &yaml)?;
            (
                default_settings.clone(),
                SettingsLoadStatus {
                    valid: true,
                    active_source: "file".to_string(),
                    error_line: None,
                    error_column: None,
                    error_message: None,
                },
                Some(default_settings),
            )
        };

        let ui_state_path = config_dir.join("ui-state.json");
        let ui_state = if ui_state_path.exists() {
            let raw = fs::read_to_string(&ui_state_path)
                .map_err(|e| map_io_error(e, "Failed to read ui-state.json"))?;
            match serde_json::from_str::<UiState>(&raw) {
                Ok(parsed) => parsed,
                Err(err) => {
                    eprintln!(
                        "[persistence] ui-state.json parse failed at line={} col={}; backing up and resetting to default",
                        err.line(),
                        err.column()
                    );
                    let backups_dir = config_dir.join("backups");
                    let ts = Local::now().format("%Y%m%d-%H%M%S").to_string();
                    let mut backup_path =
                        backups_dir.join(format_backup_filename("ui-state.json", &ts));
                    if backup_path.exists() {
                        let nanos = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.subsec_nanos())
                            .unwrap_or(0);
                        backup_path = backups_dir.join(format_backup_filename(
                            "ui-state.json",
                            &format!("{ts}-{nanos}"),
                        ));
                    }
                    atomic_write_str(&backup_path, &raw)?;
                    if let Err(prune_err) = prune_backups(&backups_dir, Utc::now().timestamp()) {
                        eprintln!(
                            "[persistence] backup prune failed: code={:?}",
                            prune_err.code
                        );
                    }

                    let default_ui = UiState::default();
                    let json = serde_json::to_string_pretty(&default_ui).map_err(|ser_err| {
                        AppError::with_detail(
                            ErrorCode::InternalError,
                            "Failed to serialize default ui-state.json",
                            ser_err.to_string(),
                        )
                    })?;
                    atomic_write_str(&ui_state_path, &json)?;
                    default_ui
                }
            }
        } else {
            let default_ui = UiState::default();
            let json = serde_json::to_string_pretty(&default_ui).map_err(|err| {
                AppError::with_detail(
                    ErrorCode::InternalError,
                    "Failed to serialize default ui-state.json",
                    err.to_string(),
                )
            })?;
            atomic_write_str(&ui_state_path, &json)?;
            default_ui
        };

        let db_path = resolve_active_db_path(&cache_dir, settings.library_root.as_deref());
        let conn = init_sqlite(&db_path)?;

        Ok(Self {
            config_dir,
            cache_dir,
            settings: RwLock::new(settings),
            settings_status: RwLock::new(settings_status),
            last_valid_settings: RwLock::new(last_valid),
            ui_state: RwLock::new(ui_state),
            db: Mutex::new(conn),
            self_write_guard: Mutex::new(SelfWriteGuard::new()),
            file_write_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    pub fn app_data_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn settings_path(&self) -> PathBuf {
        self.config_dir.join("settings.yaml")
    }

    pub fn ui_state_path(&self) -> PathBuf {
        self.config_dir.join("ui-state.json")
    }

    pub fn backups_dir(&self) -> PathBuf {
        self.config_dir.join("backups")
    }

    pub fn quickbar_draft_path(&self) -> PathBuf {
        self.config_dir.join("quickbar-draft.json")
    }

    pub fn pinned_files_path(&self) -> PathBuf {
        self.config_dir.join("pinned-files.json")
    }

    pub fn external_bookmarks_path(&self) -> PathBuf {
        self.config_dir.join("bookmarks.json")
    }

    pub fn recovery_dir(&self) -> PathBuf {
        self.config_dir.join("recovery")
    }

    pub fn recovery_snapshot_path(&self, storage_key: &str) -> PathBuf {
        self.recovery_dir()
            .join(format!("{}.json", compute_body_hash(storage_key)))
    }

    /// Resolves the deterministic storage key for a recovery snapshot (`abs_path` for backed files,
    /// falling back to `tab_key` for untitled scratchpad drafts) (`D-0014`).
    pub fn recovery_storage_key(snapshot: &RecoverySnapshot) -> &str {
        if !snapshot.abs_path.trim().is_empty() {
            snapshot.abs_path.as_str()
        } else {
            snapshot.tab_key.as_deref().unwrap_or("")
        }
    }

    /// Serializes concurrent read-modify-write operations targeting the same file path (`D-0014`).
    pub fn with_file_write_lock<F, T>(&self, path: &Path, f: F) -> Result<T, AppError>
    where
        F: FnOnce() -> Result<T, AppError>,
    {
        let canonical = canonicalize_watch_path(path);
        let lock = {
            let mut map = self.file_write_locks.lock().map_err(|_| {
                AppError::new(ErrorCode::InternalError, "File write lock map poisoned")
            })?;
            Arc::clone(
                map.entry(canonical)
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };
        let _guard = lock
            .lock()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "File write lock poisoned"))?;
        f()
    }

    /// Returns the isolated SQLite `.db` path inside `cache_dir` for `vault_root`.
    pub fn vault_db_path(&self, vault_root: &Path) -> PathBuf {
        resolve_vault_db_path(&self.cache_dir, vault_root)
    }

    /// Switches the active SQLite connection to the Vault-isolated cache DB inside `cache_dir`.
    /// Also records `library_root` in the fallback `cache/index.db` metadata table so cold-start
    /// recovery can still locate the active vault if `settings.yaml` becomes malformed (`D-0008`).
    pub fn switch_vault_db(&self, vault_root: &Path) -> Result<PathBuf, AppError> {
        let resolved = vault_root.to_string_lossy().to_string();
        let fallback_db_path = self.cache_dir.join("index.db");
        if let Ok(fallback_conn) = init_sqlite(&fallback_db_path) {
            let _ =
                crate::infra::sqlite::set_library_meta(&fallback_conn, "library_root", &resolved);
        }

        let db_path = self.vault_db_path(vault_root);
        let conn = init_sqlite(&db_path)?;
        let mut guard = self
            .db
            .lock()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "SQLite lock poisoned"))?;
        *guard = conn;
        Ok(db_path)
    }

    /// Removes only the Vault's SQLite cache files (`.db`/`.db-wal`/`.db-shm`) in `cache_dir`,
    /// leaving `config_dir` (`settings.yaml`, bookmarks, etc.) untouched.
    pub fn clear_vault_cache(&self, vault_root: &Path) -> Result<(), AppError> {
        let db_path = self.vault_db_path(vault_root);
        remove_sqlite_files(&db_path)
    }

    /// Records an internal write in `SelfWriteGuard` to suppress `notify` loopbacks (`C8.5`).
    pub fn record_self_write(&self, path: &Path, body_hash: &str) {
        let canonical = canonicalize_watch_path(path);
        let now_ms = Utc::now().timestamp_millis();
        if let Ok(mut guard) = self.self_write_guard.lock() {
            guard.record_write(&canonical, body_hash, now_ms);
        }
    }

    /// Checks whether an external modify callback matches our own recent write (`C8.5`).
    pub fn should_suppress_external_modify(&self, path: &Path, disk_body_hash: &str) -> bool {
        let canonical = canonicalize_watch_path(path);
        let now_ms = Utc::now().timestamp_millis();
        if let Ok(mut guard) = self.self_write_guard.lock() {
            guard.should_suppress_modify(&canonical, disk_body_hash, now_ms)
        } else {
            false
        }
    }

    /// Clears cached self-write state for a deleted or moved-away file path (`C8.5`).
    pub fn clear_self_write(&self, path: &Path) {
        let canonical = canonicalize_watch_path(path);
        if let Ok(mut guard) = self.self_write_guard.lock() {
            guard.clear_path(&canonical);
        }
    }

    /// Persists the Quick Bar draft to `$APP_DATA_DIR/quickbar-draft.json` (`C6.1`).
    pub fn save_quickbar_draft(&self, draft: &QuickBarDraft) -> Result<(), AppError> {
        let json = serde_json::to_string_pretty(draft).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to serialize quickbar-draft.json",
                err.to_string(),
            )
        })?;
        atomic_write_str(&self.quickbar_draft_path(), &json)
    }

    /// Loads `$APP_DATA_DIR/quickbar-draft.json` if present (`C6.1`).
    pub fn load_quickbar_draft(&self) -> Result<Option<QuickBarDraft>, AppError> {
        let path = self.quickbar_draft_path();
        if !path.is_file() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| map_io_error(e, "Failed to read quickbar-draft.json"))?;
        let parsed = serde_json::from_str::<QuickBarDraft>(&raw).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to parse quickbar-draft.json",
                err.to_string(),
            )
        })?;
        Ok(Some(parsed))
    }

    /// Removes `$APP_DATA_DIR/quickbar-draft.json` if present (`C6.1`).
    pub fn clear_quickbar_draft(&self) -> Result<(), AppError> {
        let path = self.quickbar_draft_path();
        if path.exists() {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(map_io_error(err, "Failed to remove quickbar-draft.json")),
            }
        }
        Ok(())
    }

    /// Persists an unsaved editor recovery snapshot under `$APP_DATA_DIR/recovery/` (`C6.1`, `D-0014`).
    pub fn save_recovery_snapshot(&self, snapshot: &RecoverySnapshot) -> Result<(), AppError> {
        let storage_key = Self::recovery_storage_key(snapshot);
        if storage_key.trim().is_empty() {
            return Err(AppError::new(
                ErrorCode::ValidationError,
                "Recovery snapshot requires abs_path or tab_key",
            ));
        }
        let dir = self.recovery_dir();
        if !dir.exists() {
            fs::create_dir_all(&dir)
                .map_err(|e| map_io_error(e, "Failed to create recovery directory"))?;
        }
        let json = serde_json::to_string_pretty(snapshot).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to serialize recovery snapshot",
                err.to_string(),
            )
        })?;
        atomic_write_str(&self.recovery_snapshot_path(storage_key), &json)
    }

    /// Lists all recovery snapshots under `$APP_DATA_DIR/recovery/`, sorted newest first (`C6.1`).
    pub fn list_recovery_snapshots(&self) -> Result<Vec<RecoverySnapshot>, AppError> {
        let dir = self.recovery_dir();
        if !dir.is_dir() {
            return Ok(Vec::new());
        }

        let entries =
            fs::read_dir(&dir).map_err(|e| map_io_error(e, "Failed to read recovery directory"))?;
        let mut snapshots = Vec::new();

        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            match fs::read_to_string(&path) {
                Ok(raw) => match serde_json::from_str::<RecoverySnapshot>(&raw) {
                    Ok(snap) => snapshots.push(snap),
                    Err(err) => {
                        eprintln!(
                            "[persistence] invalid recovery snapshot json: line={} col={}",
                            err.line(),
                            err.column()
                        );
                    }
                },
                Err(err) => {
                    eprintln!("[persistence] failed to read recovery snapshot: {err}");
                }
            }
        }

        snapshots.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        Ok(snapshots)
    }

    /// Removes the recovery snapshot corresponding to `abs_path` if present (`C6.1`).
    pub fn clear_recovery_snapshot(&self, abs_path: &str) -> Result<(), AppError> {
        let path = self.recovery_snapshot_path(abs_path);
        if path.exists() {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(map_io_error(err, "Failed to remove recovery snapshot")),
            }
        }
        Ok(())
    }

    /// Returns the current in-memory settings and load diagnostics (`C4.2`).
    pub fn settings_get(&self) -> Result<SettingsSnapshot, AppError> {
        let settings = self
            .settings
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?
            .clone();
        let status = self
            .settings_status
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings status lock poisoned"))?
            .clone();
        Ok(SettingsSnapshot { settings, status })
    }

    /// Applies a partial `SettingsPatch`, validates, and atomically persists `settings.yaml` (`C4.2`, `D-0008`).
    /// Never overwrites `settings.yaml` when the on-disk file is currently invalid (`D-0008`).
    pub fn settings_update(&self, patch: SettingsPatch) -> Result<SettingsSnapshot, AppError> {
        let status_valid = self
            .settings_status
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings status lock poisoned"))?
            .valid;
        if !status_valid {
            return Err(AppError::new(
                ErrorCode::SettingsParseError,
                "settings.yaml 当前存在语法错误，已只读保护，请修复后再修改设置",
            ));
        }

        let current = self
            .settings
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?
            .clone();
        let next = apply_settings_patch(&current, &patch)?;
        let yaml = serialize_settings_yaml(&next)?;
        atomic_write_str(&self.settings_path(), &yaml)?;

        let next_status = SettingsLoadStatus {
            valid: true,
            active_source: "file".to_string(),
            error_line: None,
            error_column: None,
            error_message: None,
        };

        {
            let mut guard = self
                .settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?;
            *guard = next.clone();
        }
        {
            let mut last_guard = self
                .last_valid_settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Last valid lock poisoned"))?;
            *last_guard = Some(next.clone());
        }
        {
            let mut status_guard = self.settings_status.write().map_err(|_| {
                AppError::new(ErrorCode::InternalError, "Settings status lock poisoned")
            })?;
            *status_guard = next_status.clone();
        }

        Ok(SettingsSnapshot {
            settings: next,
            status: next_status,
        })
    }

    /// Re-reads `settings.yaml` from disk in read-only mode; never overwrites invalid files (`D-0008`).
    pub fn reload_settings(&self) -> Result<SettingsSnapshot, AppError> {
        let settings_path = self.settings_path();
        if !settings_path.exists() {
            return self.settings_get();
        }

        let raw = fs::read_to_string(&settings_path)
            .map_err(|e| map_io_error(e, "Failed to read settings.yaml"))?;

        let prev_valid = self
            .last_valid_settings
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Last valid lock poisoned"))?
            .clone();

        let (next_settings, next_status) = parse_settings_yaml(&raw, prev_valid.as_ref());

        {
            let mut guard = self
                .settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?;
            *guard = next_settings.clone();
        }
        {
            let mut status_guard = self.settings_status.write().map_err(|_| {
                AppError::new(ErrorCode::InternalError, "Settings status lock poisoned")
            })?;
            *status_guard = next_status.clone();
        }
        if next_status.valid {
            let mut last_guard = self
                .last_valid_settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Last valid lock poisoned"))?;
            *last_guard = Some(next_settings.clone());
        }

        Ok(SettingsSnapshot {
            settings: next_settings,
            status: next_status,
        })
    }

    /// Exports the current valid settings to `dest_path` as canonical YAML (`C4.2`).
    pub fn settings_export(&self, dest_path: &str) -> Result<(), AppError> {
        let trimmed = dest_path.trim();
        if trimmed.is_empty() {
            return Err(AppError::new(
                ErrorCode::ValidationError,
                "Export destination path must not be empty",
            ));
        }

        let current = self
            .settings
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?
            .clone();
        let yaml = serialize_settings_yaml(&current)?;
        let expanded = expand_tilde(trimmed);
        if let Some(parent) = expanded.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| map_io_error(e, "Failed to create export directory"))?;
            }
        }
        atomic_write_str(&expanded, &yaml)
    }

    /// Imports and validates a YAML file from `src_path` (`C4.2`, `D-0008`).
    /// If invalid, preserves existing `settings.yaml` and in-memory settings untouched.
    pub fn settings_import(&self, src_path: &str) -> Result<SettingsSnapshot, AppError> {
        let trimmed = src_path.trim();
        if trimmed.is_empty() {
            return Err(AppError::new(
                ErrorCode::ValidationError,
                "Import source path must not be empty",
            ));
        }

        let expanded = expand_tilde(trimmed);
        if !expanded.exists() {
            return Err(AppError::with_detail(
                ErrorCode::NotFound,
                "Settings file not found",
                expanded.to_string_lossy().to_string(),
            ));
        }

        let raw = fs::read_to_string(&expanded)
            .map_err(|e| map_io_error(e, "Failed to read import settings file"))?;
        let (next_settings, next_status) = parse_settings_yaml(&raw, None);

        if !next_status.valid {
            let msg = next_status
                .error_message
                .clone()
                .unwrap_or_else(|| "Invalid settings YAML".to_string());
            let detail = match (next_status.error_line, next_status.error_column) {
                (Some(line), Some(col)) => format!("line {line}, column {col}: {msg}"),
                _ => msg.clone(),
            };
            return Err(AppError::with_detail(
                ErrorCode::SettingsParseError,
                msg,
                detail,
            ));
        }

        let settings_path = self.settings_path();
        if settings_path.exists() {
            if let Ok(existing_raw) = fs::read_to_string(&settings_path) {
                let backups_dir = self.backups_dir();
                fs::create_dir_all(&backups_dir)
                    .map_err(|e| map_io_error(e, "Failed to create backups directory"))?;
                let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
                let backup_name = format_backup_filename("settings.yaml", &stamp);
                let backup_path = backups_dir.join(backup_name);
                atomic_write_str(&backup_path, &existing_raw)?;
                let _ = prune_backups(&backups_dir, Utc::now().timestamp());
            }
        }

        let canonical_yaml = serialize_settings_yaml(&next_settings)?;
        atomic_write_str(&settings_path, &canonical_yaml)?;

        let final_status = SettingsLoadStatus {
            valid: true,
            active_source: "file".to_string(),
            error_line: None,
            error_column: None,
            error_message: None,
        };

        {
            let mut guard = self
                .settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?;
            *guard = next_settings.clone();
        }
        {
            let mut last_guard = self
                .last_valid_settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Last valid lock poisoned"))?;
            *last_guard = Some(next_settings.clone());
        }
        {
            let mut status_guard = self.settings_status.write().map_err(|_| {
                AppError::new(ErrorCode::InternalError, "Settings status lock poisoned")
            })?;
            *status_guard = final_status.clone();
        }

        Ok(SettingsSnapshot {
            settings: next_settings,
            status: final_status,
        })
    }

    /// Returns the current `UiState` snapshot (`C4.2`).
    pub fn ui_state_get(&self) -> Result<UiState, AppError> {
        let state = self
            .ui_state
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "UiState lock poisoned"))?
            .clone();
        Ok(state)
    }

    /// Validates and persists a single whitelisted key update to `ui-state.json` (`C4.2`, `C6.3`).
    pub fn ui_state_set(
        &self,
        key: UiStatePatchKey,
        value: serde_json::Value,
    ) -> Result<UiState, AppError> {
        let mut guard = self
            .ui_state
            .write()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "UiState lock poisoned"))?;
        let mut next = guard.clone();
        next.apply_patch(key, value)?;

        let json = serde_json::to_string_pretty(&next).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to serialize ui-state.json",
                err.to_string(),
            )
        })?;
        atomic_write_str(&self.ui_state_path(), &json)?;
        *guard = next.clone();
        Ok(next)
    }

    /// Updates main window position/size in memory without triggering disk I/O on every drag frame (`D-0014`).
    pub fn update_main_window_geometry(
        &self,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    ) -> Result<(), AppError> {
        if width < 320 || height < 240 {
            return Ok(());
        }
        let mut guard = self
            .ui_state
            .write()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "UiState lock poisoned"))?;
        guard.windows.main.x = x;
        guard.windows.main.y = y;
        guard.windows.main.width = width;
        guard.windows.main.height = height;
        Ok(())
    }

    /// Flushes the current in-memory `UiState` to `ui-state.json` atomically (`D-0014`).
    pub fn flush_ui_state(&self) -> Result<(), AppError> {
        let snapshot = self
            .ui_state
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "UiState lock poisoned"))?
            .clone();
        let json = serde_json::to_string_pretty(&snapshot).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to serialize ui-state.json",
                err.to_string(),
            )
        })?;
        atomic_write_str(&self.ui_state_path(), &json)
    }

    /// Resolves the active `library_root`: when `settings.yaml` is valid, its `library_root`
    /// is the single source of truth; falls back to SQLite `library_meta` only when `settings.yaml` is invalid.
    pub fn current_library_root(&self) -> Result<Option<String>, AppError> {
        let status_valid = self
            .settings_status
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings status lock poisoned"))?
            .valid;

        let from_settings = self
            .settings
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?
            .library_root
            .clone();

        if status_valid || from_settings.is_some() {
            return Ok(from_settings);
        }

        let conn = self
            .db
            .lock()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "SQLite lock poisoned"))?;
        get_library_meta(&conn, "library_root")
    }

    /// Updates `library_root` in memory and persists to `settings.yaml` if currently valid (`D-0008`).
    pub(crate) fn update_library_root_in_settings(&self, root: &str) -> Result<(), AppError> {
        self.update_settings_with(|settings| {
            settings.library_root = Some(root.to_string());
        })
    }

    /// Updates `hotkey.quick_bar` in memory and persists to `settings.yaml` if currently valid (`D-0004`, `D-0008`).
    pub(crate) fn update_hotkey_in_settings(&self, combo: &str) -> Result<(), AppError> {
        self.update_settings_with(|settings| {
            settings.hotkey.quick_bar = combo.to_string();
        })
    }

    fn update_settings_with<F>(&self, mutator: F) -> Result<(), AppError>
    where
        F: FnOnce(&mut Settings),
    {
        let status_valid = self
            .settings_status
            .read()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings status lock poisoned"))?
            .valid;

        let updated = {
            let mut guard = self
                .settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Settings lock poisoned"))?;
            mutator(&mut guard);
            guard.clone()
        };

        if status_valid {
            let yaml = serialize_settings_yaml(&updated)?;
            atomic_write_str(&self.settings_path(), &yaml)?;
            let mut last_guard = self
                .last_valid_settings
                .write()
                .map_err(|_| AppError::new(ErrorCode::InternalError, "Last valid lock poisoned"))?;
            *last_guard = Some(updated);
        }

        Ok(())
    }

    /// Executes a closure with locked access to the SQLite connection.
    pub fn with_db<F, T>(&self, f: F) -> Result<T, AppError>
    where
        F: FnOnce(&Connection) -> Result<T, AppError>,
    {
        let conn = self
            .db
            .lock()
            .map_err(|_| AppError::new(ErrorCode::InternalError, "SQLite lock poisoned"))?;
        f(&conn)
    }

    /// Reads deduplicated pinned external file paths from `<app_data_dir>/pinned-files.json`.
    pub fn list_pinned_files(&self) -> Result<Vec<String>, AppError> {
        let path = self.pinned_files_path();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| map_io_error(e, "Failed to read pinned-files.json"))?;
        let parsed: Vec<String> = serde_json::from_str(&raw).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to parse pinned-files.json",
                err.to_string(),
            )
        })?;
        let mut seen = std::collections::HashSet::new();
        let mut deduped = Vec::new();
        for item in parsed {
            let trimmed = item.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                deduped.push(trimmed.to_string());
            }
        }
        Ok(deduped)
    }

    /// Toggles an external file in `<app_data_dir>/pinned-files.json` and returns the new pinned state.
    pub fn toggle_pinned_file(&self, abs_path: &str) -> Result<bool, AppError> {
        let trimmed = abs_path.trim();
        if trimmed.is_empty() {
            return Err(AppError::new(
                ErrorCode::ValidationError,
                "abs_path cannot be empty",
            ));
        }

        let mut items = self.list_pinned_files()?;
        let pinned = if let Some(pos) = items.iter().position(|p| p == trimmed) {
            items.remove(pos);
            false
        } else {
            items.push(trimmed.to_string());
            true
        };

        let json = serde_json::to_string_pretty(&items).map_err(|err| {
            AppError::with_detail(
                ErrorCode::InternalError,
                "Failed to serialize pinned-files.json",
                err.to_string(),
            )
        })?;
        atomic_write_str(&self.pinned_files_path(), &json)?;
        Ok(pinned)
    }

    /// Builds `AppInfo` reflecting the current `library_root` (`C3.4`, `M0-02`).
    pub fn app_info(&self, version: &str, platform: &str) -> Result<AppInfo, AppError> {
        let library_root = self.current_library_root()?;
        Ok(AppInfo::new(
            version,
            platform,
            library_root,
            ActivationPolicy::Accessory,
        ))
    }
}
