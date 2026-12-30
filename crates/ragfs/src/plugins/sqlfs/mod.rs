//! SQLFS - Database-backed File System
//!
//! This module provides a persistent file system implementation backed by
//! SQLite or MySQL/TiDB. Features include:
//!
//! - Persistent storage (survives server restarts)
//! - ACID transactions
//! - LRU cache for directory listings
//! - Multiple database backends
//! - Maximum file size limit (5MB)

pub mod backend;
pub mod cache;

use async_trait::async_trait;
use backend::{create_backend, DatabaseBackend, MAX_FILE_SIZE, MAX_FILE_SIZE_MB};
use cache::ListDirCache;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use tokio::sync::{RwLock, Semaphore};

use crate::core::{
    ConfigParameter, Error, FileInfo, FileSystem, PluginConfig, Result, ServicePlugin, WriteFlag,
};

/// Bound SQLFS/MySQL/PostgreSQL blocking workers so concurrent requests waiting
/// on the database connection cannot exhaust Tokio's shared blocking pool and
/// starve unrelated filesystem work.
const SQLFS_DB_IO_BUDGET: usize = 32;
static SQLFS_DB_IO: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(SQLFS_DB_IO_BUDGET)));

/// SQLFS - Database-backed file system
pub struct SQLFileSystem {
    backend: Arc<RwLock<Box<dyn DatabaseBackend>>>,
    cache: ListDirCache,
}

impl SQLFileSystem {
    /// Create a new SQLFS instance
    ///
    /// # Arguments
    /// * `config` - Plugin configuration containing database connection parameters
    pub fn new(config: &PluginConfig) -> Result<Self> {
        // Create database backend (schema init and optimizations happen inside)
        let backend = create_backend(&config.params)?;

        tracing::info!("SQLFS backend created: {}", backend.driver_name(),);

        // Create cache from config
        let cache_enabled = config
            .params
            .get("cache_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let cache_max_size = config
            .params
            .get("cache_max_size")
            .and_then(|v| v.as_int())
            .unwrap_or(1000) as usize;

        let cache_ttl = config
            .params
            .get("cache_ttl_seconds")
            .and_then(|v| v.as_int())
            .unwrap_or(5);

        let cache = ListDirCache::new(cache_max_size, cache_ttl as u64, cache_enabled);

        tracing::info!(
            "SQLFS initialized with backend: {}, cache: {} (max_size: {}, ttl: {}s)",
            backend.driver_name(),
            cache_enabled,
            cache_max_size,
            cache_ttl
        );

        Ok(Self {
            backend: Arc::new(RwLock::new(backend)),
            cache,
        })
    }

    /// Normalize path to ensure consistent format
    fn normalize_path(path: &str) -> String {
        if path.is_empty() || path == "/" {
            return "/".to_string();
        }

        // Ensure starts with /
        let mut result = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{}", path)
        };

        // Remove trailing slash (except for root)
        if result.len() > 1 && result.ends_with('/') {
            result.pop();
        }

        // Collapse double slashes
        while result.contains("//") {
            result = result.replace("//", "/");
        }

        result
    }

    /// Get file name from full path
    fn file_name(path: &str) -> String {
        if path == "/" {
            return "/".to_string();
        }

        let normalized = Self::normalize_path(path);
        normalized.rsplit('/').next().unwrap_or("").to_string()
    }

    /// Run one synchronous database operation on Tokio's blocking pool.
    ///
    /// # Arguments
    /// * `job` - Blocking database work that uses the SQL backend directly
    ///
    /// # Returns
    /// The operation result converted back into the async SQLFS call path.
    async fn run_blocking_db<T, F>(&self, job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&dyn DatabaseBackend) -> Result<T> + Send + 'static,
    {
        let permit = SQLFS_DB_IO
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| Error::internal(format!("sqlfs blocking budget closed: {e}")))?;
        let backend = Arc::clone(&self.backend);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let backend = backend.blocking_read();
            job(backend.as_ref())
        })
        .await
        .map_err(|e| Error::internal(format!("sqlfs blocking task join error: {e}")))?
    }
}

impl Default for SQLFileSystem {
    fn default() -> Self {
        // Create with default SQLite in-memory database
        let config = PluginConfig::single_backend("sqlfs", "/sqlfs", HashMap::new());

        Self::new(&config).expect("Failed to create default SQLFS")
    }
}

#[async_trait]
impl FileSystem for SQLFileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();

        self.run_blocking_db(move |backend| {
            // Check parent directory exists
            let parent = backend.parent_path(&normalized_for_db);
            if parent != "/" {
                match backend.is_directory(&parent)? {
                    true => {}
                    false => {
                        if backend.path_exists(&parent)? {
                            return Err(Error::NotADirectory(parent));
                        }
                        return Err(Error::not_found(&parent));
                    }
                }
            }

            // Check if file already exists
            if backend.path_exists(&normalized_for_db)? {
                return Err(Error::already_exists(&normalized_for_db));
            }

            // Create empty file
            backend.create_file(&normalized_for_db, 0o644, &[])?;
            Ok(())
        })
        .await?;

        // Invalidate parent cache
        self.cache.invalidate_parent(&normalized).await;

        Ok(())
    }

    async fn mkdir(&self, path: &str, mode: u32) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();

        self.run_blocking_db(move |backend| {
            // Check parent directory exists
            let parent = backend.parent_path(&normalized_for_db);
            if parent != "/" {
                match backend.is_directory(&parent)? {
                    true => {}
                    false => {
                        if backend.path_exists(&parent)? {
                            return Err(Error::NotADirectory(parent));
                        }
                        return Err(Error::not_found(&parent));
                    }
                }
            }

            // Check if directory already exists
            if backend.path_exists(&normalized_for_db)? {
                return Err(Error::already_exists(&normalized_for_db));
            }

            // Create directory
            let mode_to_use = if mode == 0 { 0o755 } else { mode };
            backend.create_directory(&normalized_for_db, mode_to_use)?;
            Ok(())
        })
        .await?;

        // Invalidate parent cache
        self.cache.invalidate_parent(&normalized).await;

        Ok(())
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);

        if normalized == "/" {
            return Err(Error::invalid_operation("cannot remove root directory"));
        }

        let normalized_for_db = normalized.clone();
        self.run_blocking_db(move |backend| {
            // Check if exists
            if !backend.path_exists(&normalized_for_db)? {
                return Err(Error::not_found(&normalized_for_db));
            }

            // Check if it's a directory
            if backend.is_directory(&normalized_for_db)? {
                // Check if directory is empty
                let pattern = format!("{}/%", normalized_for_db);
                let child_count = backend.count_by_pattern(&pattern)?;
                if child_count > 0 {
                    return Err(Error::DirectoryNotEmpty(normalized_for_db));
                }
            }

            // Delete entry
            backend.delete_entry(&normalized_for_db)?;
            Ok(())
        })
        .await?;

        // Invalidate caches
        self.cache.invalidate_parent(&normalized).await;
        self.cache.invalidate(&normalized).await;

        Ok(())
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();

        self.run_blocking_db(move |backend| {
            const BATCH_SIZE: usize = 1000;

            if normalized_for_db == "/" {
                // Delete all children except root
                loop {
                    let deleted = backend.delete_entries_by_pattern("/%", Some("/"))?;
                    if deleted == 0 || deleted < BATCH_SIZE {
                        break;
                    }
                }
                return Ok(());
            }

            // Delete path and all children
            loop {
                let pattern = format!("{}/%", normalized_for_db);
                let deleted = backend.delete_entries_by_pattern(&pattern, None)?;
                if deleted == 0 || deleted < BATCH_SIZE {
                    break;
                }
            }

            // Delete the entry itself
            backend.delete_entry(&normalized_for_db)?;
            Ok(())
        })
        .await?;

        // Invalidate caches
        if normalized == "/" {
            self.cache.invalidate_prefix("/").await;
            return Ok(());
        }
        self.cache.invalidate_parent(&normalized).await;
        self.cache.invalidate_prefix(&normalized).await;

        Ok(())
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        Ok(self.read_bytes(path, offset, size).await?.to_vec())
    }

    async fn read_bytes(&self, path: &str, offset: u64, size: u64) -> Result<bytes::Bytes> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        match self
            .run_blocking_db(move |backend| backend.read_file(&normalized_for_db))
            .await?
        {
            Some((is_dir, data)) => {
                if is_dir {
                    return Err(Error::IsADirectory(normalized));
                }

                let data = bytes::Bytes::from(data);
                let data_len = data.len();
                let offset = offset as usize;

                if offset >= data_len {
                    return Ok(bytes::Bytes::new());
                }

                let end = if size == 0 {
                    data_len
                } else {
                    std::cmp::min(offset + size as usize, data_len)
                };

                Ok(data.slice(offset..end))
            }
            None => Err(Error::not_found(&normalized)),
        }
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        let normalized = Self::normalize_path(path);

        // Check file size limit
        if data.len() > MAX_FILE_SIZE {
            return Err(Error::invalid_operation(format!(
                "file size exceeds maximum limit of {}MB (got {} bytes)",
                MAX_FILE_SIZE_MB,
                data.len()
            )));
        }

        // SQLFS doesn't support offset writes (like object store)
        if offset > 0 {
            return Err(Error::invalid_operation(
                "SQLFS does not support offset writes",
            ));
        }

        let normalized_for_db = normalized.clone();
        let data_owned = data.to_vec();
        let created_new = self
            .run_blocking_db(move |backend| {
                let exists = backend.path_exists(&normalized_for_db)?;

                if exists {
                    // Check if it's a directory
                    if backend.is_directory(&normalized_for_db)? {
                        return Err(Error::IsADirectory(normalized_for_db.clone()));
                    }

                    if matches!(flags, WriteFlag::CreateNew) {
                        return Err(Error::AlreadyExists(normalized_for_db.clone()));
                    }

                    backend.update_file(&normalized_for_db, &data_owned)?;
                    Ok(false)
                } else {
                    if !matches!(flags, WriteFlag::Create | WriteFlag::CreateNew) {
                        return Err(Error::not_found(&normalized_for_db));
                    }

                    let parent = backend.parent_path(&normalized_for_db);
                    if parent != "/" && !backend.is_directory(&parent)? {
                        return Err(Error::not_found(&parent));
                    }

                    backend.create_file(&normalized_for_db, 0o644, &data_owned)?;
                    Ok(true)
                }
            })
            .await?;

        if created_new {
            self.cache.invalidate_parent(&normalized).await;
        }

        Ok(data.len() as u64)
    }

    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        let expected_owned = expected.to_vec();
        let new_data_owned = new_data.to_vec();
        let changed = self
            .run_blocking_db(move |backend| {
                backend.compare_and_update_file(
                    &normalized_for_db,
                    &expected_owned,
                    &new_data_owned,
                )
            })
            .await?;
        if changed {
            self.cache.invalidate_parent(&normalized).await;
        }
        Ok(changed)
    }

    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        let expected_owned = expected.to_vec();
        let changed = self
            .run_blocking_db(move |backend| {
                backend.compare_and_delete_file(&normalized_for_db, &expected_owned)
            })
            .await?;
        if changed {
            self.cache.invalidate_parent(&normalized).await;
        }
        Ok(changed)
    }

    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<crate::core::ListSortBy>,
        sort_order: Option<crate::core::SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        let normalized = Self::normalize_path(path);

        // Try cache first
        if let Some(files) = self.cache.get(&normalized).await {
            return Ok(crate::core::filesystem::apply_read_dir_options(
                files, offset, limit, sort_by, sort_order,
            ));
        }

        let normalized_for_db = normalized.clone();
        let list_path = normalized.clone();
        let entries = self
            .run_blocking_db(move |backend| {
                if !backend.path_exists(&normalized_for_db)? {
                    return Err(Error::not_found(&normalized_for_db));
                }

                if !backend.is_directory(&normalized_for_db)? {
                    return Err(Error::NotADirectory(normalized_for_db));
                }

                backend.list_directory(&list_path)
            })
            .await?;

        // Convert to FileInfo
        let mut files = Vec::new();
        for entry in entries {
            files.push(FileInfo {
                name: Self::file_name(&entry.path),
                size: entry.size as u64,
                mode: entry.mode,
                mod_time: std::time::UNIX_EPOCH
                    .checked_add(std::time::Duration::from_secs(entry.mod_time as u64))
                    .unwrap_or(std::time::UNIX_EPOCH),
                is_dir: entry.is_dir,
            });
        }

        // Cache the result
        self.cache.put(normalized.clone(), files.clone()).await;

        Ok(crate::core::filesystem::apply_read_dir_options(
            files, offset, limit, sort_by, sort_order,
        ))
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        match self
            .run_blocking_db(move |backend| backend.get_metadata(&normalized_for_db))
            .await?
        {
            Some(meta) => Ok(FileInfo {
                name: Self::file_name(&normalized),
                size: meta.size as u64,
                mode: meta.mode,
                mod_time: std::time::UNIX_EPOCH
                    .checked_add(std::time::Duration::from_secs(meta.mod_time as u64))
                    .unwrap_or(std::time::UNIX_EPOCH),
                is_dir: meta.is_dir,
            }),
            None => Err(Error::not_found(&normalized)),
        }
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let old_normalized = Self::normalize_path(old_path);
        let new_normalized = Self::normalize_path(new_path);

        if old_normalized == "/" || new_normalized == "/" {
            return Err(Error::invalid_operation("cannot rename root directory"));
        }

        let old_for_db = old_normalized.clone();
        let new_for_db = new_normalized.clone();
        self.run_blocking_db(move |backend| {
            // Check old path exists
            if !backend.path_exists(&old_for_db)? {
                return Err(Error::not_found(&old_for_db));
            }

            // Check new path doesn't exist
            if backend.path_exists(&new_for_db)? {
                return Err(Error::already_exists(&new_for_db));
            }

            // Check new parent exists
            let new_parent = backend.parent_path(&new_for_db);
            if new_parent != "/" && !backend.is_directory(&new_parent)? {
                return Err(Error::not_found(&new_parent));
            }

            // Rename entry
            backend.rename_path(&old_for_db, &new_for_db)?;

            // If it's a directory, rename children
            if backend.is_directory(&new_for_db)? {
                backend.rename_children(&old_for_db, &new_for_db)?;
            }
            Ok(())
        })
        .await?;

        // Invalidate caches
        self.cache.invalidate_parent(&old_normalized).await;
        self.cache.invalidate_parent(&new_normalized).await;
        self.cache.invalidate(&old_normalized).await;
        self.cache.invalidate_prefix(&old_normalized).await;

        Ok(())
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        self.run_blocking_db(move |backend| {
            if !backend.path_exists(&normalized_for_db)? {
                return Err(Error::not_found(&normalized_for_db));
            }

            backend.update_mode(&normalized_for_db, mode)?;
            Ok(())
        })
        .await
    }

    async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let normalized_for_db = normalized.clone();
        self.run_blocking_db(move |backend| {
            match backend.read_file(&normalized_for_db)? {
                Some((is_dir, mut data)) => {
                    if is_dir {
                        return Err(Error::IsADirectory(normalized_for_db));
                    }

                    data.resize(size as usize, 0);
                    backend.update_file(&normalized_for_db, &data)?;
                    Ok(())
                }
                None => Err(Error::not_found(&normalized_for_db)),
            }
        })
        .await
    }
}

/// SQLFS Plugin
pub struct SQLFSPlugin {
    config_params: Vec<ConfigParameter>,
}

impl SQLFSPlugin {
    /// Create a new SQLFSPlugin
    pub fn new() -> Self {
        Self {
            config_params: vec![
                ConfigParameter::optional(
                    "backend",
                    "string",
                    "sqlite",
                    "Database backend (sqlite, mysql, tidb)",
                ),
                ConfigParameter::optional(
                    "db_path",
                    "string",
                    ":memory:",
                    "Database file path (SQLite only)",
                ),
                ConfigParameter::optional(
                    "host",
                    "string",
                    "127.0.0.1",
                    "Database host (MySQL/TiDB)",
                ),
                ConfigParameter::optional("port", "int", "3306", "Database port (MySQL/TiDB)"),
                ConfigParameter::optional("user", "string", "root", "Database user (MySQL/TiDB)"),
                ConfigParameter::optional(
                    "password",
                    "string",
                    "",
                    "Database password (MySQL/TiDB)",
                ),
                ConfigParameter::optional(
                    "database",
                    "string",
                    "sqlfs",
                    "Database name (MySQL/TiDB)",
                ),
                ConfigParameter::optional(
                    "cache_enabled",
                    "bool",
                    "true",
                    "Enable directory listing cache",
                ),
                ConfigParameter::optional("cache_max_size", "int", "1000", "Maximum cache entries"),
                ConfigParameter::optional("cache_ttl_seconds", "int", "5", "Cache TTL in seconds"),
            ],
        }
    }
}

impl Default for SQLFSPlugin {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl ServicePlugin for SQLFSPlugin {
    fn name(&self) -> &str {
        "sqlfs"
    }

    fn version(&self) -> &str {
        "0.1.0"
    }

    fn description(&self) -> &str {
        "Database-backed file system with SQLite and MySQL/TiDB support"
    }

    fn readme(&self) -> &str {
        r#"# SQLFS - Database-backed File System

A persistent file system backed by SQLite or MySQL/TiDB.

## Features

- Persistent storage (survives server restarts)
- Full POSIX-like file system operations
- Multiple database backends (SQLite, MySQL, TiDB)
- ACID transactions
- LRU cache for directory listings
- Maximum file size: 5MB

## Configuration

### SQLite Backend (Local Testing)
```yaml
plugins:
  sqlfs:
    enabled: true
    path: /sqlfs
    config:
      backend: sqlite
      db_path: sqlfs.db
      cache_enabled: true
      cache_max_size: 1000
      cache_ttl_seconds: 5
```

### MySQL/TiDB Backend
```yaml
plugins:
  sqlfs:
    enabled: true
    path: /sqlfs
    config:
      backend: mysql
      host: localhost
      port: 3306
      user: root
      password: password
      database: sqlfs
      cache_enabled: true
```

## Usage

Create a directory:
```
agfs mkdir /sqlfs/mydir
```

Write a file:
```
echo "Hello, World!" | agfs write /sqlfs/mydir/file.txt
```

Read a file:
```
agfs cat /sqlfs/mydir/file.txt
```

List directory:
```
agfs ls /sqlfs/mydir
```

## Notes

- SQLFS does not support offset writes (like object store)
- Maximum file size is 5MB per file
- Use MemFS or StreamFS for larger files
"#
    }

    async fn validate(&self, config: &PluginConfig) -> Result<()> {
        // Validate backend type
        let backend = config
            .params
            .get("backend")
            .and_then(|v| v.as_string())
            .unwrap_or("sqlite");

        let valid_backends = ["sqlite", "sqlite3", "mysql", "tidb"];
        if !valid_backends.contains(&backend) {
            return Err(Error::config(format!(
                "unsupported backend: {} (valid: {})",
                backend,
                valid_backends.join(", ")
            )));
        }

        // Validate cache settings if provided
        if let Some(v) = config.params.get("cache_enabled") {
            v.as_bool()
                .ok_or_else(|| Error::config("cache_enabled must be a boolean"))?;
        }

        if let Some(v) = config.params.get("cache_max_size") {
            v.as_int()
                .ok_or_else(|| Error::config("cache_max_size must be an integer"))?;
        }

        if let Some(v) = config.params.get("cache_ttl_seconds") {
            v.as_int()
                .ok_or_else(|| Error::config("cache_ttl_seconds must be an integer"))?;
        }

        Ok(())
    }

    async fn initialize(&self, config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        let fs = SQLFileSystem::new(&config)?;
        Ok(Box::new(fs))
    }

    fn config_params(&self) -> &[ConfigParameter] {
        &self.config_params
    }
}

#[cfg(test)]
mod tests {
    use super::*;


    #[test]
    fn run_blocking_db_bounds_blocking_threads() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let fs = Arc::new(SQLFileSystem::default());
            let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let max_active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let mut tasks = Vec::new();
            for _ in 0..64 {
                let fs = Arc::clone(&fs);
                let active = Arc::clone(&active);
                let max_active = Arc::clone(&max_active);
                tasks.push(tokio::spawn(async move {
                    fs.run_blocking_db(move |_| {
                        let current = active
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                            + 1;
                        max_active.fetch_max(current, std::sync::atomic::Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        Ok(())
                    })
                    .await
                }));
            }
            for task in tasks {
                task.await.unwrap().unwrap();
            }
            let observed = max_active.load(std::sync::atomic::Ordering::SeqCst);
            assert!(observed > 0);
            assert!(
                observed <= SQLFS_DB_IO_BUDGET,
                "expected at most {SQLFS_DB_IO_BUDGET} concurrent SQLFS blocking jobs, observed {observed}"
            );
        });
    }

    /// Write one test file in SQLFS.
    async fn write_file(fs: &SQLFileSystem, path: &str, data: &[u8]) {
        fs.write(path, data, 0, WriteFlag::Create).await.unwrap();
    }

    /// Read one test file from SQLFS.
    async fn read_file(fs: &SQLFileSystem, path: &str) -> Vec<u8> {
        fs.read(path, 0, 0).await.unwrap()
    }

    #[tokio::test]
    async fn test_sqlfs_basic() {
        let config =
            PluginConfig::single_backend("sqlfs", "/sqlfs", std::collections::HashMap::new());

        let plugin = SQLFSPlugin::new();
        assert!(plugin.validate(&config).await.is_ok());

        let fs = plugin.initialize(config).await.unwrap();

        // Create and write
        fs.write("/test.txt", b"hello", 0, WriteFlag::Create)
            .await
            .unwrap();

        // Read
        let data = fs.read("/test.txt", 0, 0).await.unwrap();
        assert_eq!(data, b"hello");

        // Stat
        let info = fs.stat("/test.txt").await.unwrap();
        assert_eq!(info.size, 5);
        assert!(!info.is_dir);
    }

    #[tokio::test]
    async fn test_sqlfs_directories() {
        let fs = SQLFileSystem::default();

        // Create directory
        fs.mkdir("/testdir", 0o755).await.unwrap();

        // Create file in directory
        write_file(&fs, "/testdir/file.txt", b"data").await;

        // List directory
        let entries = fs
            .read_dir("/testdir", None, None, None, None)
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "file.txt");

        // Cannot remove non-empty directory
        assert!(fs.remove("/testdir").await.is_err());

        // Can remove with remove_all
        fs.remove_all("/testdir").await.unwrap();
        assert!(fs.stat("/testdir").await.is_err());
    }

    #[tokio::test]
    async fn test_sqlfs_rename() {
        let fs = SQLFileSystem::default();

        write_file(&fs, "/old.txt", b"data").await;

        fs.rename("/old.txt", "/new.txt").await.unwrap();

        assert!(fs.stat("/old.txt").await.is_err());
        assert_eq!(read_file(&fs, "/new.txt").await, b"data");
    }

    #[tokio::test]
    async fn test_sqlfs_truncate() {
        let fs = SQLFileSystem::default();

        write_file(&fs, "/trunc.txt", b"hello world").await;

        fs.truncate("/trunc.txt", 5).await.unwrap();

        assert_eq!(read_file(&fs, "/trunc.txt").await, b"hello");
    }

    #[tokio::test]
    async fn test_sqlfs_file_size_limit() {
        let fs = SQLFileSystem::default();

        // Create data larger than MAX_FILE_SIZE
        let big_data = vec![0u8; MAX_FILE_SIZE + 1];

        let result = fs.write("/big.txt", &big_data, 0, WriteFlag::Create).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_sqlfs_offset_write_rejected() {
        let fs = SQLFileSystem::default();

        let result = fs.write("/test.txt", b"data", 10, WriteFlag::Create).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_sqlfs_nested_directories() {
        let fs = SQLFileSystem::default();

        fs.mkdir("/a", 0o755).await.unwrap();
        fs.mkdir("/a/b", 0o755).await.unwrap();
        write_file(&fs, "/a/b/file.txt", b"nested").await;

        // List /a should only show /a/b
        let entries = fs.read_dir("/a", None, None, None, None).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "b");
        assert!(entries[0].is_dir);

        // Read nested file
        assert_eq!(read_file(&fs, "/a/b/file.txt").await, b"nested");
    }

    #[tokio::test]
    async fn test_sqlfs_read_with_offset_and_size() {
        let fs = SQLFileSystem::default();

        write_file(&fs, "/range.txt", b"hello world").await;

        // Read with offset
        let data = fs.read("/range.txt", 6, 0).await.unwrap();
        assert_eq!(data, b"world");

        // Read with offset and size
        let data = fs.read("/range.txt", 0, 5).await.unwrap();
        assert_eq!(data, b"hello");

        // Read beyond end
        let data = fs.read("/range.txt", 100, 0).await.unwrap();
        assert!(data.is_empty());

        // Owned bytes read preserves range semantics.
        assert_eq!(
            fs.read_bytes("/range.txt", 6, 0).await.unwrap().as_ref(),
            b"world"
        );
        assert_eq!(
            fs.read_bytes("/range.txt", 0, 5).await.unwrap().as_ref(),
            b"hello"
        );
        assert!(fs.read_bytes("/range.txt", 100, 0).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_sqlfs_chmod() {
        let fs = SQLFileSystem::default();

        write_file(&fs, "/perm.txt", b"data").await;

        fs.chmod("/perm.txt", 0o600).await.unwrap();

        let info = fs.stat("/perm.txt").await.unwrap();
        assert_eq!(info.mode, 0o600);
    }
}
