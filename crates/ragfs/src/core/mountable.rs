//! MountableFS - A filesystem that routes operations to mounted plugins
//!
//! This module implements the core MountableFS which acts as a router,
//! directing filesystem operations to the appropriate mounted plugin based
//! on the path prefix.

use async_trait::async_trait;
use radix_trie::{Trie, TrieCommon};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::RwLock;
use tracing::warn;

use crate::lock::{AutoPathLockAction, PathLockKind, PathLockManager, PathLockRequest};
use crate::metrics::{lock_metrics, merge_metrics, operation_metrics, RagfsMetric};
use crate::multibackend::factory::build_inactive_multi_write_fs;
use crate::multibackend::types::MultiBackendBuildContext;
use crate::plugins::{LocalFileSystem, QueueFileSystem};
use crate::shape::validate::ensure_backend_shape;

use super::internal_names::is_hidden_internal_name;

use super::encryption_wrapper::EncryptionWrappedFS;
use super::errors::{Error, Result};
use super::filesystem::{
    apply_read_dir_options, paginate_entries, sort_directory_entries, validate_virtual_path,
    FileSystem,
};
use super::grep::LocalGrepCandidate;
use super::multibackend_wrapper::MultiWriteWrappedFS;
use super::plugin::ServicePlugin;
use super::stats::{FilesystemStats, StatsCollector};
use super::stats_wrapper::StatsWrappedFS;
use super::types::{
    BackendsConfig, FileInfo, GlobPage, GrepContentCallback, GrepFilesResult, GrepOptions, GrepResult,
    PluginConfig, TreeEntry, WriteFlag,
};
#[cfg(feature = "cache")]
use crate::cache::CachedFileSystem;
#[cfg(feature = "cache")]
use crate::cache_runtime::CacheRuntime;

/// Information about a mounted filesystem
#[derive(Clone)]
struct MountInfo {
    /// The mount path (e.g., "/memfs")
    path: String,

    /// The filesystem instance (wrapped with statistics)
    fs: Arc<dyn FileSystem>,

    /// The raw plugin backend before encryption wrapping (for read_raw/write_raw).
    /// None for multi-write mounts.
    raw_fs: Option<Arc<dyn FileSystem>>,

    /// The statistics collector for this mount
    stats: Arc<StatsCollector>,

    /// The plugin that created this filesystem
    plugin_name: String,

}

const DEFAULT_RAW_COPY_CHUNK_SIZE: usize = 8 * 1024 * 1024;

/// MountableFS routes filesystem operations to mounted plugins
///
/// This is the core component that allows multiple filesystem implementations
/// to coexist at different mount points. It uses a radix trie for efficient
/// path-based routing.
pub struct MountableFS {
    /// Radix trie for fast path lookup
    mounts: Arc<RwLock<Trie<String, MountInfo>>>,

    /// Plugin registry for creating new filesystem instances
    registry: Arc<RwLock<HashMap<String, Arc<dyn ServicePlugin>>>>,

    /// Global encryption config (root_key + provider_type), shared across all mounts.
    /// When set, single-backend mounts are wrapped with EncryptionWrappedFS;
    /// multi-write mounts use it for per-backend encryption decisions.
    encryption_root_key: RwLock<Option<[u8; 32]>>,
    encryption_provider_type: RwLock<Option<u8>>,

    /// PathLock manager, injected once before the stack starts serving requests.
    pathlock_manager: OnceLock<Arc<PathLockManager>>,

    /// Optional cache configuration shared by mounted filesystems.
    #[cfg(feature = "cache")]
    cache: Option<MountCacheConfig>,

    /// Named runtimes available to cache-backed mounted modules.
    #[cfg(feature = "cache")]
    cache_runtimes: HashMap<String, Arc<CacheRuntime>>,
}

#[cfg(feature = "cache")]
#[derive(Clone)]
struct MountCacheConfig {
    runtime: Arc<CacheRuntime>,
    service_name: String,
    shared_redis_ttl: Option<Duration>,
}

impl MountableFS {
    /// Return whether one plugin may be wrapped by EncryptionWrappedFS.
    ///
    /// Encrypted whole-file publish now depends on overwrite-on-publish
    /// semantics (`replace(temp, final)`). Keep this gate at the wrapper
    /// creation entrypoint so unsupported backends fail fast before mounting.
    fn supports_encrypted_publish(plugin_name: &str) -> bool {
        matches!(plugin_name, "localfs" | "s3fs" | "memfs")
    }

    /// Return the raw backend for one mounted path when raw access is supported.
    fn raw_backend_for_mount<'a>(
        mount_info: &'a MountInfo,
        op_name: &str,
    ) -> Result<&'a Arc<dyn FileSystem>> {
        if Self::as_multiwrite(&mount_info.fs).is_some() {
            return Err(Error::invalid_operation(format!(
                "{} is not supported for multi-write mounts",
                op_name
            )));
        }
        mount_info.raw_fs.as_ref().ok_or_else(|| {
            Error::internal(format!(
                "raw backend is unavailable for mount '{}'",
                mount_info.path
            ))
        })
    }

    /// Try to unwrap a mounted filesystem stack to the underlying multi-write wrapper.
    fn as_multiwrite(fs: &Arc<dyn FileSystem>) -> Option<&MultiWriteWrappedFS> {
        Self::as_multiwrite_ref(fs.as_ref())
    }

    fn as_multiwrite_ref(fs: &dyn FileSystem) -> Option<&MultiWriteWrappedFS> {
        let any = fs as &dyn std::any::Any;
        if let Some(mw) = any.downcast_ref::<MultiWriteWrappedFS>() {
            return Some(mw);
        }
        if let Some(stats) = any.downcast_ref::<StatsWrappedFS>() {
            return Self::as_multiwrite(stats.inner_fs());
        }
        if let Some(enc) = any.downcast_ref::<EncryptionWrappedFS>() {
            return Self::as_multiwrite(enc.inner_fs());
        }
        #[cfg(feature = "cache")]
        if let Some(cache) = any.downcast_ref::<CachedFileSystem>() {
            return Self::as_multiwrite_ref(cache.inner_fs());
        }
        #[cfg(feature = "cache")]
        if let Some(arc) = any.downcast_ref::<ArcFileSystem>() {
            return Self::as_multiwrite(&arc.0);
        }
        None
    }

    fn as_queuefs_ref(fs: &dyn FileSystem) -> Option<&QueueFileSystem> {
        let any = fs as &dyn std::any::Any;
        if let Some(queuefs) = any.downcast_ref::<QueueFileSystem>() {
            return Some(queuefs);
        }
        if let Some(stats) = any.downcast_ref::<StatsWrappedFS>() {
            return Self::as_queuefs_ref(stats.inner_fs().as_ref());
        }
        None
    }

    async fn shutdown_mount(mount_info: &MountInfo) -> Result<()> {
        if let Some(queuefs) = Self::as_queuefs_ref(mount_info.fs.as_ref()) {
            queuefs.shutdown().await?;
        }
        Ok(())
    }

    /// Return whether a mounted wrapper chain contains encryption-owned pathlock.
    fn encryption_handles_pathlock_ref(fs: &dyn FileSystem) -> bool {
        let any = fs as &dyn std::any::Any;
        if any.downcast_ref::<EncryptionWrappedFS>().is_some() {
            return true;
        }
        if let Some(multiwrite) = any.downcast_ref::<MultiWriteWrappedFS>() {
            return multiwrite.encryption_handles_pathlock();
        }
        if let Some(stats) = any.downcast_ref::<StatsWrappedFS>() {
            return Self::encryption_handles_pathlock_ref(stats.inner_fs().as_ref());
        }
        #[cfg(feature = "cache")]
        if let Some(cache) = any.downcast_ref::<CachedFileSystem>() {
            return Self::encryption_handles_pathlock_ref(cache.inner_fs());
        }
        #[cfg(feature = "cache")]
        if let Some(arc) = any.downcast_ref::<ArcFileSystem>() {
            return Self::encryption_handles_pathlock_ref(arc.0.as_ref());
        }
        false
    }

    #[cfg(feature = "cache")]
    fn as_cached(fs: &Arc<dyn FileSystem>) -> Option<&CachedFileSystem> {
        let any = fs.as_ref() as &dyn std::any::Any;
        if let Some(cache) = any.downcast_ref::<CachedFileSystem>() {
            return Some(cache);
        }
        if let Some(stats) = any.downcast_ref::<StatsWrappedFS>() {
            return Self::as_cached(stats.inner_fs());
        }
        if let Some(enc) = any.downcast_ref::<EncryptionWrappedFS>() {
            return Self::as_cached(enc.inner_fs());
        }
        None
    }

    #[cfg(feature = "cache")]
    async fn invalidate_cache_after_raw_write(mount_info: &MountInfo, rel_path: &str) {
        if let Some(cache) = Self::as_cached(&mount_info.fs) {
            cache.invalidate_external_write(rel_path).await;
        }
    }

    /// Return whether the mounted encryption wrapper owns pathlock for this path.
    pub async fn encryption_handles_pathlock(&self, path: &str) -> bool {
        let Ok((mount_info, _)) = self.find_mount(path).await else {
            return false;
        };
        Self::encryption_handles_pathlock_ref(mount_info.fs.as_ref())
    }

    /// Create a new MountableFS
    pub fn new() -> Self {
        Self {
            mounts: Arc::new(RwLock::new(Trie::new())),
            registry: Arc::new(RwLock::new(HashMap::new())),
            encryption_root_key: RwLock::new(None),
            encryption_provider_type: RwLock::new(None),
            pathlock_manager: OnceLock::new(),
            #[cfg(feature = "cache")]
            cache: None,
            #[cfg(feature = "cache")]
            cache_runtimes: HashMap::new(),
        }
    }

    /// Create a MountableFS that shares a runtime without enabling CacheFS.
    #[cfg(feature = "cache")]
    pub fn with_shared_cache_runtime(runtime: Arc<CacheRuntime>) -> Self {
        Self::with_cache_runtimes(HashMap::from([("default".to_string(), runtime)]))
    }

    /// Create a MountableFS that shares named runtimes without enabling CacheFS.
    #[cfg(feature = "cache")]
    pub fn with_cache_runtimes(cache_runtimes: HashMap<String, Arc<CacheRuntime>>) -> Self {
        Self {
            mounts: Arc::new(RwLock::new(Trie::new())),
            registry: Arc::new(RwLock::new(HashMap::new())),
            encryption_root_key: RwLock::new(None),
            encryption_provider_type: RwLock::new(None),
            pathlock_manager: OnceLock::new(),
            cache: None,
            cache_runtimes,
        }
    }

    /// Create a MountableFS backed by the unified CacheRuntime.
    #[cfg(feature = "cache")]
    pub fn with_cache_runtime(runtime: Arc<CacheRuntime>, service_name: impl Into<String>) -> Self {
        Self::with_cache_runtime_and_shared_redis_ttl(runtime, service_name, None)
    }

    /// Create a MountableFS backed by the unified CacheRuntime and a shared-Redis TTL.
    #[cfg(feature = "cache")]
    pub fn with_cache_runtime_and_shared_redis_ttl(
        runtime: Arc<CacheRuntime>,
        service_name: impl Into<String>,
        shared_redis_ttl: Option<Duration>,
    ) -> Self {
        Self::with_cache_runtimes_and_shared_redis_ttl(
            HashMap::from([("default".to_string(), runtime.clone())]),
            runtime,
            service_name,
            shared_redis_ttl,
        )
    }

    /// Create a MountableFS with named runtimes and a selected CacheFS Runtime.
    #[cfg(feature = "cache")]
    pub fn with_cache_runtimes_and_shared_redis_ttl(
        cache_runtimes: HashMap<String, Arc<CacheRuntime>>,
        runtime: Arc<CacheRuntime>,
        service_name: impl Into<String>,
        shared_redis_ttl: Option<Duration>,
    ) -> Self {
        Self {
            mounts: Arc::new(RwLock::new(Trie::new())),
            registry: Arc::new(RwLock::new(HashMap::new())),
            encryption_root_key: RwLock::new(None),
            encryption_provider_type: RwLock::new(None),
            pathlock_manager: OnceLock::new(),
            cache: Some(MountCacheConfig {
                runtime: runtime.clone(),
                service_name: service_name.into(),
                shared_redis_ttl,
            }),
            cache_runtimes,
        }
    }

    /// Set the global encryption configuration for per-mount encryption wrapping.
    pub async fn set_encryption_config(
        &self,
        root_key: Option<[u8; 32]>,
        provider_type: Option<u8>,
    ) {
        *self.encryption_root_key.write().await = root_key;
        *self.encryption_provider_type.write().await = provider_type;
    }

    /// Set the pathlock manager for dual-path exact lock in EncryptionWrappedFS.
    pub async fn set_pathlock_manager(&self, manager: Arc<PathLockManager>) {
        if self.pathlock_manager.set(manager).is_err() {
            panic!("pathlock manager must only be initialized once");
        }
    }

    /// Get the encryption root key and provider type.
    async fn get_encryption_config(&self) -> (Option<[u8; 32]>, Option<u8>) {
        let rk = *self.encryption_root_key.read().await;
        let pt = *self.encryption_provider_type.read().await;
        (rk, pt)
    }

    /// Register a plugin
    ///
    /// # Arguments
    /// * `plugin` - The plugin to register
    pub async fn register_plugin<P: ServicePlugin + 'static>(&self, plugin: P) {
        let name = plugin.name().to_string();
        let mut registry = self.registry.write().await;
        registry.insert(name, Arc::new(plugin));
    }

    /// Mount a filesystem at the specified path
    ///
    /// # Arguments
    /// * `config` - Plugin configuration including mount path
    ///
    /// # Errors
    /// * `Error::MountPointExists` - If a filesystem is already mounted at this path
    /// * `Error::Plugin` - If the plugin is not registered or initialization fails
    pub async fn mount(&self, config: PluginConfig) -> Result<()> {
        let mount_path = config.mount_path.clone();

        // Normalize path (ensure it starts with / and doesn't end with /)
        let normalized_path = normalize_path(&mount_path);

        // Check if already mounted
        {
            let mounts = self.mounts.read().await;
            if mounts.get(&normalized_path).is_some() {
                return Err(Error::MountPointExists(normalized_path));
            }
        }

        // Get plugin from registry
        let plugin = {
            let registry = self.registry.read().await;
            registry
                .get(&config.name)
                .cloned()
                .ok_or_else(|| Error::plugin(format!("Plugin '{}' not registered", config.name)))?
        };

        // Validate configuration
        plugin.validate(&config).await?;

        let (enc_root_key, enc_provider_type) = self.get_encryption_config().await;
        #[cfg(feature = "cache")]
        let encryption_enabled = enc_root_key.is_some() && enc_provider_type.is_some();

        // Branch: multi-write vs single backend
        let (inner_fs, raw_fs): (Arc<dyn FileSystem>, Option<Arc<dyn FileSystem>>) = match &config
            .backups
        {
            None => {
                // Single backend: initialize plugin, optionally wrap raw storage with cache, then
                // wrap with encryption. This keeps shared cache providers ciphertext-only.
                // Control plugins (queuefs, serverinfofs) are dynamic virtual filesystems; never
                // cache or encrypt them.
                let raw = plugin.initialize(config.clone()).await?;
                let raw_arc: Arc<dyn FileSystem> = Arc::from(raw);
                let is_control_plugin = matches!(config.name.as_str(), "queuefs" | "serverinfofs");
                if !is_control_plugin {
                    ensure_backend_shape(
                        &raw_arc,
                        &config.name,
                        enc_root_key.is_some() && enc_provider_type.is_some(),
                        enc_provider_type,
                        enc_root_key,
                    )
                    .await?;
                }
                #[cfg(feature = "cache")]
                let storage_fs = if is_control_plugin {
                    raw_arc.clone()
                } else {
                    self.maybe_wrap_cache(raw_arc.clone())
                };
                #[cfg(not(feature = "cache"))]
                let storage_fs = raw_arc.clone();

                let inner: Arc<dyn FileSystem> = if is_control_plugin {
                    storage_fs
                } else {
                    match (enc_root_key, enc_provider_type) {
                        (Some(rk), Some(pt)) => {
                            if !Self::supports_encrypted_publish(&config.name) {
                                return Err(Error::config(format!(
                                    "encrypted backend '{}' must support replace() semantics",
                                    config.name
                                )));
                            }
                            let pl_mgr = self
                                .pathlock_manager
                                .get()
                                .cloned()
                                .expect("pathlock manager must be initialized before mount");
                            Arc::new(EncryptionWrappedFS::new(
                                storage_fs,
                                rk,
                                pt,
                                pl_mgr,
                                normalized_path.clone(),
                            ))
                        }
                        _ => storage_fs,
                    }
                };
                (inner, Some(raw_arc))
            }
            Some(bc) => {
                // Multi-write: build MultiWriteWrappedFS
                warn!(
                    "multi-write metadata locking is process-local only; multi-instance shared-primary mounts are not safe"
                );
                let mw = self.build_multi_write_fs(&config, bc).await?;
                let arc: Arc<dyn FileSystem> = Arc::new(mw);
                #[cfg(feature = "cache")]
                let arc = match &self.cache {
                    Some(cache) => Arc::new(
                        CachedFileSystem::with_runtime(
                            Box::new(ArcFileSystem(arc)),
                            cache.runtime.clone(),
                            &cache.service_name,
                        )
                        .with_shared_redis_ttl(cache.shared_redis_ttl),
                    ),
                    None => arc,
                };
                (arc, None)
            }
        };

        // Wrap with statistics
        let wrapped_fs = StatsWrappedFS::with_arc(inner_fs);
        let stats_collector = wrapped_fs.stats_collector();

        // Add to mounts
        let mount_info = MountInfo {
            path: normalized_path.clone(),
            fs: Arc::from(Box::new(wrapped_fs) as Box<dyn FileSystem>),
            raw_fs,
            stats: stats_collector,
            plugin_name: config.name.clone(),
        };
        let mounted_fs = mount_info.fs.clone();
        let mut mounts = self.mounts.write().await;
        mounts.insert(normalized_path, mount_info);
        drop(mounts);
        if let Some(multiwrite) = Self::as_multiwrite(&mounted_fs) {
            multiwrite.activate();
        }

        Ok(())
    }

    /// Build a MultiWriteWrappedFS from primary + backup configurations.
    ///
    /// Steps:
    /// 1. Initialize primary backend via registry, optionally wrap with EncryptionWrappedFS
    /// 2. Initialize each backup backend via registry, optionally wrap with EncryptionWrappedFS
    /// 3. Validate: unique names, primary has no operations, redirect targets exist
    /// 4. Assemble MultiWriteWrappedFS
    async fn build_multi_write_fs(
        &self,
        config: &PluginConfig,
        bc: &BackendsConfig,
    ) -> Result<MultiWriteWrappedFS> {
        let (enc_root_key, enc_provider_type) = self.get_encryption_config().await;
        let pathlock_manager = self.pathlock_manager.get().cloned().ok_or_else(|| {
            Error::config("pathlock manager must be initialized before multi-write mount")
        })?;
        build_inactive_multi_write_fs(
            &self.registry,
            config,
            bc,
            MultiBackendBuildContext {
                enc_root_key,
                enc_provider_type,
                pathlock_manager,
                backend_prefix: config.mount_path.clone(),
                #[cfg(feature = "cache")]
                cache_runtimes: self.cache_runtimes.clone(),
            },
        )
        .await
    }

    #[cfg(feature = "cache")]
    fn maybe_wrap_cache(&self, fs: Arc<dyn FileSystem>) -> Arc<dyn FileSystem> {
        match &self.cache {
            Some(cache) => Arc::new(
                CachedFileSystem::with_runtime(
                    Box::new(ArcFileSystem(fs)),
                    cache.runtime.clone(),
                    &cache.service_name,
                )
                .with_shared_redis_ttl(cache.shared_redis_ttl),
            ),
            None => fs,
        }
    }

    /// Unmount a filesystem at the specified path
    ///
    /// # Arguments
    /// * `path` - The mount path to unmount
    ///
    /// # Errors
    /// * `Error::MountPointNotFound` - If no filesystem is mounted at this path
    pub async fn unmount(&self, path: &str) -> Result<()> {
        let normalized_path = normalize_path(path);
        let mount_info = {
            let mounts = self.mounts.read().await;
            mounts
                .get(&normalized_path)
                .cloned()
                .ok_or_else(|| Error::MountPointNotFound(normalized_path.clone()))?
        };

        Self::shutdown_mount(&mount_info).await?;

        let mut mounts = self.mounts.write().await;
        if mounts.remove(&normalized_path).is_none() {
            return Err(Error::MountPointNotFound(normalized_path));
        }

        Ok(())
    }

    /// Stop background work owned by all mounted filesystems.
    pub async fn shutdown(&self) -> Result<()> {
        let mounts = {
            let mounts = self.mounts.read().await;
            mounts
                .iter()
                .map(|(_, mount_info)| mount_info.clone())
                .collect::<Vec<_>>()
        };
        for mount_info in mounts {
            Self::shutdown_mount(&mount_info).await?;
        }
        Ok(())
    }

    /// List all mount points
    ///
    /// # Returns
    /// A vector of tuples containing (mount_path, plugin_name)
    pub async fn list_mounts(&self) -> Vec<(String, String)> {
        let mounts = self.mounts.read().await;
        mounts
            .iter()
            .map(|(path, info)| (path.clone(), info.plugin_name.clone()))
            .collect()
    }

    /// Resolve only paths and callbacks; workers open the files on demand.
    pub(super) async fn prepare_parallel_grep(
        &self,
        paths: &[&str],
    ) -> Option<Vec<LocalGrepCandidate>> {
        let mut candidates = Vec::with_capacity(paths.len());
        for path in paths {
            let (mount, relative) = self.find_mount(path).await.ok()?;
            let mut decrypt_callbacks = Vec::new();
            let local = Self::local_grep_backend(mount.fs.as_ref(), &relative, &mut decrypt_callbacks)?;
            if !local.parallel_grep_enabled() {
                return None;
            }
            candidates.push(LocalGrepCandidate {
                actual: local.resolve_path(&relative).ok()?,
                relative,
                input: (*path).to_owned(),
                decrypt_callbacks,
            });
        }
        Some(candidates)
    }

    /// Follow the same wrappers and primary backend as a mounted directory grep.
    fn local_grep_backend<'a>(
        fs: &'a dyn FileSystem,
        path: &str,
        callbacks: &mut Vec<GrepContentCallback>,
    ) -> Option<&'a LocalFileSystem> {
        let any = fs as &dyn std::any::Any;
        if let Some(stats) = any.downcast_ref::<StatsWrappedFS>() {
            return Self::local_grep_backend(stats.inner_fs().as_ref(), path, callbacks);
        }
        if let Some(encryption) = any.downcast_ref::<EncryptionWrappedFS>() {
            let local = Self::local_grep_backend(encryption.inner_fs().as_ref(), path, callbacks)?;
            callbacks.extend(encryption.grep_decrypt_callback(path));
            return Some(local);
        }
        if let Some(multi) = any.downcast_ref::<MultiWriteWrappedFS>() {
            return Self::local_grep_backend(multi.primary_grep_backend(), path, callbacks);
        }
        #[cfg(feature = "cache")]
        if let Some(cache) = any.downcast_ref::<CachedFileSystem>() {
            return Self::local_grep_backend(cache.inner_fs(), path, callbacks);
        }
        #[cfg(feature = "cache")]
        if let Some(arc) = any.downcast_ref::<ArcFileSystem>() {
            return Self::local_grep_backend(arc.0.as_ref(), path, callbacks);
        }
        any.downcast_ref::<LocalFileSystem>()
    }

    /// Get statistics for a specific mount point
    ///
    /// # Arguments
    /// * `path` - The mount path
    ///
    /// # Returns
    /// The filesystem statistics for the mount
    pub async fn get_mount_stats(&self, path: &str) -> Result<FilesystemStats> {
        let normalized_path = normalize_path(path);
        let mounts = self.mounts.read().await;

        let mount_info = mounts
            .get(&normalized_path)
            .ok_or_else(|| Error::MountPointNotFound(normalized_path.clone()))?;

        Ok(mount_info.stats.snapshot().await)
    }

    /// Get aggregated statistics for all mount points
    ///
    /// # Returns
    /// A map of mount path to filesystem statistics
    pub async fn get_all_stats(&self) -> HashMap<String, (String, FilesystemStats)> {
        let mounts = self.mounts.read().await;
        let mut result = HashMap::new();

        for (path, info) in mounts.iter() {
            let stats = info.stats.snapshot().await;
            result.insert(path.clone(), (info.plugin_name.clone(), stats));
        }

        result
    }

    /// Read current mount and lock collectors; return merged, sorted native metrics or an error.
    pub async fn metrics(&self) -> Result<Vec<RagfsMetric>> {
        let mut mounts: Vec<_> = {
            let mounts = self.mounts.read().await;
            mounts.iter().map(|(_, info)| info.clone()).collect()
        };
        mounts.sort_by(|a, b| a.path.cmp(&b.path));

        let mut metrics = Vec::new();
        for mount in mounts {
            metrics.extend(operation_metrics(
                &mount.plugin_name,
                &mount.stats.snapshot().await,
            ));
            #[cfg(feature = "cache")]
            if let Some(cache) = Self::as_cached(&mount.fs) {
                metrics.extend(crate::metrics::cache_metrics(cache.metrics().snapshot()));
            }
            if let Some(multiwrite) = Self::as_multiwrite(&mount.fs) {
                metrics.extend(multiwrite.metrics().await?);
            }
        }
        if let Some(manager) = self.pathlock_manager.get() {
            metrics.extend(lock_metrics(manager.metrics_snapshot().await));
        }
        merge_metrics(metrics)
    }

    /// Read raw bytes from the underlying plugin backend, bypassing the encryption layer.
    ///
    /// Used by tests to verify ciphertext on disk and by cp/persist for verbatim blob copies.
    pub async fn read_raw(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        let raw = Self::raw_backend_for_mount(&mount_info, "read_raw")?;
        raw.read(&rel_path, offset, size).await
    }

    /// Write raw bytes to the underlying plugin backend, bypassing the encryption layer.
    ///
    /// Counterpart to `read_raw` for cp/persist verbatim blob copies.
    pub async fn write_raw(&self, path: &str, data: &[u8], flags: WriteFlag) -> Result<u64> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        let raw = Self::raw_backend_for_mount(&mount_info, "write_raw")?;
        raw.write(&rel_path, data, 0, flags).await
    }

    /// Copy one file within the same mounted filesystem while preserving raw bytes when possible.
    pub async fn copy_within_mount(&self, src_path: &str, dst_path: &str) -> Result<bool> {
        let (src_mount, src_rel_path) = self.find_mount(src_path).await?;
        let (dst_mount, dst_rel_path) = self.find_mount(dst_path).await?;

        if src_mount.path != dst_mount.path {
            return Ok(false);
        }

        if normalize_path(&src_rel_path) == normalize_path(&dst_rel_path) {
            return Ok(true);
        }

        let multiwrite = Self::as_multiwrite(&src_mount.fs);
        let raw_backend = src_mount.raw_fs.clone();
        if multiwrite.is_none() && raw_backend.is_none() {
            return Ok(false);
        }

        let manager =
            self.pathlock_manager.get().cloned().ok_or_else(|| {
                Error::config("pathlock manager must be initialized before raw copy")
            })?;
        let request = PathLockRequest {
            path: dst_path.to_string(),
            kind: PathLockKind::Exact,
        };
        let auto_lease = match manager.resolve_auto_pathlock_action(&[request]).await {
            Ok(AutoPathLockAction::Disabled | AutoPathLockAction::Covered(_)) => None,
            Ok(AutoPathLockAction::Acquire) => Some(
                manager
                    .acquire_exact(dst_path, Duration::ZERO, None)
                    .await?,
            ),
            Err(error) => {
                return Err(Error::internal(format!("lock lease error: {error}")));
            }
        };

        let result = if let Some(multiwrite) = multiwrite {
            multiwrite
                .copy_within_primary(&src_rel_path, &dst_rel_path)
                .await
        } else {
            match Self::copy_raw_within_mount(
                raw_backend.expect("raw backend checked above"),
                &src_rel_path,
                &dst_rel_path,
            )
            .await
            {
                Ok(()) => {
                    #[cfg(feature = "cache")]
                    Self::invalidate_cache_after_raw_write(&dst_mount, &dst_rel_path).await;
                    Ok(true)
                }
                Err(error) => Err(error),
            }
        };

        let release = match auto_lease {
            Some(lease) => manager.release(&lease).await,
            None => Ok(()),
        };
        match (result, release) {
            (Err(error), _) => Err(error),
            (Ok(performed), Ok(())) => Ok(performed),
            (Ok(_), Err(error)) => {
                Err(Error::internal(format!("copy lock release error: {error}")))
            }
        }
    }

    /// Copy one file within one raw backend in bounded-size chunks.
    async fn copy_raw_within_mount(
        raw_backend: Arc<dyn FileSystem>,
        src_rel_path: &str,
        dst_rel_path: &str,
    ) -> Result<()> {
        let source_info = raw_backend.stat(src_rel_path).await?;
        if source_info.is_dir {
            return Err(Error::IsADirectory(src_rel_path.to_string()));
        }

        raw_backend.ensure_parent_dirs(dst_rel_path, 0o755).await?;

        if source_info.size == 0 {
            raw_backend
                .write(dst_rel_path, &[], 0, WriteFlag::Create)
                .await?;
            return Ok(());
        }

        let mut offset = 0u64;
        while offset < source_info.size {
            let chunk_len = (source_info.size - offset).min(DEFAULT_RAW_COPY_CHUNK_SIZE as u64);
            let chunk = raw_backend.read(src_rel_path, offset, chunk_len).await?;
            let flag = if offset == 0 {
                WriteFlag::Create
            } else {
                WriteFlag::None
            };
            raw_backend
                .write(dst_rel_path, &chunk, offset, flag)
                .await?;
            offset = offset.saturating_add(chunk.len() as u64);
            if chunk.is_empty() {
                return Err(Error::internal(format!(
                    "raw backend returned empty chunk while copying '{}' -> '{}'",
                    src_rel_path, dst_rel_path
                )));
            }
        }

        Ok(())
    }

    /// Find the mount point for a given path
    ///
    /// # Arguments
    /// * `path` - The path to look up
    ///
    /// # Returns
    /// A tuple of (mount_info, relative_path) where relative_path is the path
    /// relative to the mount point
    ///
    /// # Errors
    /// * `Error::MountPointNotFound` - If no mount point matches the path
    async fn find_mount(&self, path: &str) -> Result<(MountInfo, String)> {
        validate_virtual_path(path)?;
        let normalized_path = normalize_path(path);
        let mounts = self.mounts.read().await;

        // Find the longest matching prefix using radix trie
        // Check for exact match first
        if let Some(mount_info) = mounts.get(&normalized_path) {
            return Ok((mount_info.clone(), "/".to_string()));
        }

        // Iterate through ancestors to find longest prefix match
        // Start with the longest possible prefix and work backwards
        let mut current = normalized_path.as_str();
        loop {
            if let Some(mount_info) = mounts.get(current) {
                let relative_path = if current == "/" {
                    normalized_path.clone()
                } else {
                    normalized_path[current.len()..].to_string()
                };
                return Ok((mount_info.clone(), relative_path));
            }

            if current == "/" {
                break;
            }

            // Find parent path by removing last component
            match current.rfind('/') {
                Some(0) => current = "/",
                Some(pos) => current = &current[..pos],
                None => break,
            }
        }

        Err(Error::MountPointNotFound(normalized_path))
    }
}

#[cfg(feature = "cache")]
struct ArcFileSystem(Arc<dyn FileSystem>);

#[cfg(feature = "cache")]
#[async_trait]
impl FileSystem for ArcFileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        self.0.create(path).await
    }

    async fn mkdir(&self, path: &str, mode: u32) -> Result<()> {
        self.0.mkdir(path, mode).await
    }

    async fn remove(&self, path: &str) -> Result<()> {
        self.0.remove(path).await
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        self.0.remove_all(path).await
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        self.0.read(path, offset, size).await
    }

    async fn read_bytes(&self, path: &str, offset: u64, size: u64) -> Result<bytes::Bytes> {
        self.0.read_bytes(path, offset, size).await
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        self.0.write(path, data, offset, flags).await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        self.0.write_owned(path, data, offset, flags).await
    }

    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<crate::core::ListSortBy>,
        sort_order: Option<crate::core::SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        self.0
            .read_dir(path, offset, limit, sort_by, sort_order)
            .await
    }

    /// List internal directory entries without changing inner filesystem semantics.
    async fn read_internal_dir(&self, path: &str) -> Result<Vec<FileInfo>> {
        self.0.read_internal_dir(path).await
    }

    /// Forward the grep path, pattern, and options to the wrapped filesystem.
    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        self.0.grep(path, pattern, options).await
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        self.0.stat(path).await
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        self.0.rename(old_path, new_path).await
    }

    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        self.0.replace(src_path, dst_path).await
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        self.0.chmod(path, mode).await
    }
}

impl Default for MountableFS {
    fn default() -> Self {
        Self::new()
    }
}

/// Normalize a path by ensuring it starts with / and doesn't end with /
fn normalize_path(path: &str) -> String {
    let mut normalized = path.trim().to_string();

    // Ensure starts with /
    if !normalized.starts_with('/') {
        normalized.insert(0, '/');
    }

    // Remove trailing / (except for root)
    if normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }

    normalized
}

// Implement FileSystem trait for MountableFS by delegating to mounted filesystems
#[async_trait]
impl FileSystem for MountableFS {
    async fn grep_files(
        self: Arc<Self>,
        paths: &[String],
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepFilesResult> {
        super::grep::grep_files(self.as_ref(), Some(&self), paths, pattern, options).await
    }

    async fn create(&self, path: &str) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.create(&rel_path).await
    }

    async fn mkdir(&self, path: &str, mode: u32) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.mkdir(&rel_path, mode).await
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.remove(&rel_path).await
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.remove_all(&rel_path).await
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.read(&rel_path, offset, size).await
    }

    async fn read_bytes(&self, path: &str, offset: u64, size: u64) -> Result<bytes::Bytes> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.read_bytes(&rel_path, offset, size).await
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.write(&rel_path, data, offset, flags).await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info
            .fs
            .write_owned(&rel_path, data, offset, flags)
            .await
    }

    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        if let Some(multiwrite) = Self::as_multiwrite(&mount_info.fs) {
            if rel_path
                .rsplit('/')
                .next()
                .is_some_and(is_hidden_internal_name)
            {
                let raw = multiwrite.primary_raw_backend().ok_or_else(|| {
                    Error::internal(format!(
                        "raw backend is unavailable for mount '{}'",
                        mount_info.path
                    ))
                })?;
                let changed = raw.compare_and_write(&rel_path, expected, new_data).await?;
                if changed {
                    #[cfg(feature = "cache")]
                    Self::invalidate_cache_after_raw_write(&mount_info, &rel_path).await;
                }
                return Ok(changed);
            }
        }
        let raw = Self::raw_backend_for_mount(&mount_info, "compare_and_write")?;
        let changed = raw.compare_and_write(&rel_path, expected, new_data).await?;
        if changed {
            #[cfg(feature = "cache")]
            Self::invalidate_cache_after_raw_write(&mount_info, &rel_path).await;
        }
        Ok(changed)
    }

    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        if let Some(multiwrite) = Self::as_multiwrite(&mount_info.fs) {
            if rel_path
                .rsplit('/')
                .next()
                .is_some_and(is_hidden_internal_name)
            {
                let raw = multiwrite.primary_raw_backend().ok_or_else(|| {
                    Error::internal(format!(
                        "raw backend is unavailable for mount '{}'",
                        mount_info.path
                    ))
                })?;
                let changed = raw.compare_and_remove(&rel_path, expected).await?;
                if changed {
                    #[cfg(feature = "cache")]
                    Self::invalidate_cache_after_raw_write(&mount_info, &rel_path).await;
                }
                return Ok(changed);
            }
        }
        let raw = Self::raw_backend_for_mount(&mount_info, "compare_and_remove")?;
        let changed = raw.compare_and_remove(&rel_path, expected).await?;
        if changed {
            #[cfg(feature = "cache")]
            Self::invalidate_cache_after_raw_write(&mount_info, &rel_path).await;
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
        let (mount_info, rel_path) = self.find_mount(path).await?;
        let mut entries = mount_info
            .fs
            .read_dir(&rel_path, None, None, None, None)
            .await?;
        entries.retain(|entry| !is_hidden_internal_name(&entry.name));
        sort_directory_entries(&mut entries);
        Ok(apply_read_dir_options(
            entries, offset, limit, sort_by, sort_order,
        ))
    }

    async fn read_internal_dir(&self, path: &str) -> Result<Vec<FileInfo>> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        let mut entries = mount_info.fs.read_internal_dir(&rel_path).await?;
        sort_directory_entries(&mut entries);
        Ok(entries)
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.stat(&rel_path).await
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let (mount_info_old, rel_old) = self.find_mount(old_path).await?;
        let (mount_info_new, rel_new) = self.find_mount(new_path).await?;

        // Ensure both paths are on the same mount
        if mount_info_old.path != mount_info_new.path {
            return Err(Error::InvalidOperation(
                "Cannot rename across different mount points".to_string(),
            ));
        }

        mount_info_old.fs.rename(&rel_old, &rel_new).await
    }

    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        let (mount_info_src, rel_src) = self.find_mount(src_path).await?;
        let (mount_info_dst, rel_dst) = self.find_mount(dst_path).await?;

        if mount_info_src.path != mount_info_dst.path {
            return Err(Error::InvalidOperation(
                "Cannot replace across different mount points".to_string(),
            ));
        }

        mount_info_src.fs.replace(&rel_src, &rel_dst).await
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.chmod(&rel_path, mode).await
    }

    async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.truncate(&rel_path, size).await
    }

    async fn ensure_parent_dirs(&self, path: &str, mode: u32) -> Result<()> {
        let (mount_info, rel_path) = self.find_mount(path).await?;
        mount_info.fs.ensure_parent_dirs(&rel_path, mode).await
    }

    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        // Route grep to the mounted plugin so plugin-specific implementations can take effect.
        // Plugins without an override use the trait's default implementation.
        let Some((mount_info, rel_path)) = super::grep::read_or_skip(self.find_mount(path).await)? else {
            return Ok(GrepResult::new());
        };

        // Exclude path only applies when it resolves to the same mount point; otherwise it
        // should not affect searching under `path`.
        let exclude_rel: Option<String> = match options.exclude_path {
            None => None,
            Some(excl_abs) => match self.find_mount(excl_abs).await {
                Ok((exclude_mount, excl_rel)) => {
                    if exclude_mount.path == mount_info.path {
                        Some(excl_rel)
                    } else {
                        None
                    }
                }
                Err(_) => None,
            },
        };

        let mut result = mount_info
            .fs
            .grep(
                &rel_path,
                pattern,
                GrepOptions {
                    exclude_path: exclude_rel.as_deref(),
                    ..options
                },
            )
            .await?;

        // Filter out internal files from public search results.
        result.matches.retain(|m| {
            m.file
                .rsplit('/')
                .next()
                .map_or(true, |name| !is_hidden_internal_name(name))
        });
        result.count = result.matches.len();
        Ok(result)
    }

    async fn tree_directory(
        &self,
        path: &str,
        show_hidden: bool,
        node_limit: Option<usize>,
        level_limit: Option<usize>,
        offset: Option<usize>,
        sort_by: Option<crate::core::ListSortBy>,
        sort_order: Option<crate::core::SortOrder>,
        directories_only: bool,
    ) -> Result<Vec<TreeEntry>> {
        let (mount_info, rel_path) = self.find_mount(path).await?;

        let mount_prefix = if mount_info.path == "/" {
            String::new()
        } else {
            mount_info.path.clone()
        };

        let mut entries = mount_info
            .fs
            .tree_directory(
                &rel_path,
                show_hidden,
                None,
                level_limit,
                None,
                sort_by,
                sort_order,
                directories_only,
            )
            .await?;

        for entry in &mut entries {
            if !mount_prefix.is_empty() {
                entry.path = if entry.path == "/" {
                    mount_prefix.clone()
                } else {
                    format!("{}{}", mount_prefix, entry.path)
                };
            }
        }

        // Filter out internal files from public tree results.
        entries.retain(|e| {
            e.path
                .rsplit('/')
                .next()
                .map_or(true, |name| !is_hidden_internal_name(name))
                && (!directories_only || e.info.is_dir)
        });

        Ok(paginate_entries(entries, offset, node_limit))
    }

    async fn glob_directory(
        &self,
        path: &str,
        pattern: &str,
        show_hidden: bool,
        page_size: Option<usize>,
        level_limit: Option<usize>,
        continuation_token: Option<String>,
    ) -> Result<GlobPage> {
        let (mount_info, rel_path) = self.find_mount(path).await?;

        let mount_prefix = if mount_info.path == "/" {
            String::new()
        } else {
            mount_info.path.clone()
        };

        let mut page = mount_info
            .fs
            .glob_directory(
                &rel_path,
                pattern,
                show_hidden,
                page_size,
                level_limit,
                continuation_token,
            )
            .await?;

        for entry in &mut page.entries {
            if !mount_prefix.is_empty() {
                entry.path = if entry.path == "/" {
                    mount_prefix.clone()
                } else {
                    format!("{}{}", mount_prefix, entry.path)
                };
            }
        }

        page.entries.retain(|entry| {
            entry
                .path
                .rsplit('/')
                .next()
                .map_or(true, |name| !is_hidden_internal_name(name))
        });

        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::BackendItemConfig;
    use crate::core::ConfigValue;
    use crate::shape::SHAPE_MANIFEST_PATH;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// Helper to create a PluginConfig for tests with new fields defaulted.
    fn test_config(name: &str, mount_path: &str) -> PluginConfig {
        PluginConfig::single_backend(name, mount_path, HashMap::new())
    }

    /// Verifies the shared-Redis TTL reaches the mount cache configuration.
    #[cfg(feature = "cache")]
    #[test]
    fn shared_redis_ttl_reaches_the_mount_cache_config() {
        use crate::cache_runtime::MemoryMockProvider;

        let runtime = CacheRuntime::memory_with_provider(Arc::new(MemoryMockProvider::new()));
        let mountable = MountableFS::with_cache_runtime_and_shared_redis_ttl(
            runtime,
            "cache-ttl-test",
            Some(Duration::from_secs(60)),
        );

        assert_eq!(
            mountable
                .cache
                .as_ref()
                .and_then(|cache| cache.shared_redis_ttl),
            Some(Duration::from_secs(60))
        );

        let without_override = MountableFS::with_cache_runtime_and_shared_redis_ttl(
            CacheRuntime::memory_with_provider(Arc::new(MemoryMockProvider::new())),
            "cache-ttl-test",
            None,
        );

        assert_eq!(
            without_override
                .cache
                .as_ref()
                .and_then(|cache| cache.shared_redis_ttl),
            None
        );
    }

    /// Helper to create a simple multi-write PluginConfig for tests.
    fn multiwrite_test_config(
        primary_backend: &str,
        backup_backend: &str,
        mount_path: &str,
    ) -> PluginConfig {
        PluginConfig {
            name: primary_backend.to_string(),
            mount_path: mount_path.to_string(),
            params: HashMap::new(),
            backups: Some(BackendsConfig {
                service_name: "mw-test".to_string(),
                instance: "default".to_string(),
                initial_partitions: 16,
                checkpoint_interval_secs: 86_400,
                reconcile_existing_data: false,
                provider: "filesystem".to_string(),
                items: vec![BackendItemConfig {
                    name: "backup1".to_string(),
                    backend: backup_backend.to_string(),
                    params: Value::Null,
                    encryption: None,
                }],
            }),
            ..PluginConfig::default()
        }
    }

    /// Build a two-backup LocalFS configuration from three persistent directories.
    fn local_multiwrite_test_config(
        primary_dir: &std::path::Path,
        backup_dirs: [(&str, &std::path::Path); 2],
    ) -> PluginConfig {
        let mut config = multiwrite_test_config("localfs", "localfs", "/local");
        config.params.insert(
            "local_dir".to_string(),
            ConfigValue::String(primary_dir.to_string_lossy().into_owned()),
        );
        config.backups.as_mut().unwrap().initial_partitions = 1;
        config.backups.as_mut().unwrap().items = backup_dirs
            .into_iter()
            .map(|(name, path)| BackendItemConfig {
                name: name.to_string(),
                backend: "localfs".to_string(),
                params: serde_json::json!({
                    "local_dir": path.to_string_lossy(),
                }),
                encryption: None,
            })
            .collect();
        config
    }

    /// Mount one LocalFS multi-write configuration with the shared lock provider.
    async fn mount_local_multiwrite_for_test(
        config: PluginConfig,
        provider: Arc<dyn crate::lock::PathLockProvider>,
    ) -> Arc<MountableFS> {
        use crate::lock::{PathLockConfig, PathLockManager};
        use crate::plugins::{memfs::MemFileSystem, LocalFSPlugin};

        let mfs = Arc::new(MountableFS::new());
        mfs.register_plugin(LocalFSPlugin::new()).await;
        let manager = Arc::new(PathLockManager::new(
            Arc::new(MemFileSystem::new()),
            provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager).await;
        mfs.mount(config).await.unwrap();
        mfs
    }

    // Mock filesystem for testing
    struct MockFS {
        name: String,
        tree_entries: Vec<TreeEntry>,
    }

    impl MockFS {
        fn new(name: &str) -> Self {
            Self {
                name: name.to_string(),
                tree_entries: vec![],
            }
        }

        fn with_tree_entries(name: &str, entries: Vec<TreeEntry>) -> Self {
            Self {
                name: name.to_string(),
                tree_entries: entries,
            }
        }
    }

    #[async_trait]
    impl FileSystem for MockFS {
        async fn create(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn mkdir(&self, _path: &str, _mode: u32) -> Result<()> {
            Ok(())
        }

        async fn remove(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn remove_all(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn read(&self, path: &str, _offset: u64, _size: u64) -> Result<Vec<u8>> {
            if path == "/_system/accounts.json" {
                return Ok(br#"{"accounts":{}}"#.to_vec());
            }
            if path == SHAPE_MANIFEST_PATH || path == "/_system/.multiwrite.json" {
                return Err(Error::not_found(path));
            }
            Ok(self.name.as_bytes().to_vec())
        }

        async fn write(
            &self,
            _path: &str,
            data: &[u8],
            _offset: u64,
            _flags: WriteFlag,
        ) -> Result<u64> {
            Ok(data.len() as u64)
        }

        async fn read_dir(
            &self,
            _path: &str,
            _offset: Option<usize>,
            _limit: Option<usize>,
            _sort_by: Option<crate::core::ListSortBy>,
            _sort_order: Option<crate::core::SortOrder>,
        ) -> Result<Vec<FileInfo>> {
            Ok(self
                .tree_entries
                .iter()
                .map(|entry| entry.info.clone())
                .collect())
        }

        async fn stat(&self, path: &str) -> Result<FileInfo> {
            if path == "/_system/.multiwrite.json" {
                return Err(Error::not_found(path));
            }
            Ok(FileInfo::new_file(path.to_string(), 0, 0o644))
        }

        async fn rename(&self, _old_path: &str, _new_path: &str) -> Result<()> {
            Ok(())
        }

        async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
            Ok(())
        }

        async fn grep(
            &self,
            path: &str,
            pattern: &str,
            _options: GrepOptions<'_>,
        ) -> Result<GrepResult> {
            let mut out = GrepResult::new();
            // Encode the received rel_path into the match so the test can assert routing worked.
            out.add_match(
                path.to_string(),
                pattern.len() as u64,
                1,
                pattern.to_string(),
            );
            Ok(out)
        }

        async fn tree_directory(
            &self,
            _path: &str,
            _show_hidden: bool,
            _node_limit: Option<usize>,
            _level_limit: Option<usize>,
            _offset: Option<usize>,
            _sort_by: Option<crate::core::ListSortBy>,
            _sort_order: Option<crate::core::SortOrder>,
            _directories_only: bool,
        ) -> Result<Vec<TreeEntry>> {
            Ok(self.tree_entries.clone())
        }
    }

    // Mock plugin for testing
    struct MockPlugin {
        name: String,
        tree_entries: Option<Vec<TreeEntry>>,
    }

    struct CountingPlugin {
        reads: Arc<AtomicU64>,
    }

    struct CountingFs {
        reads: Arc<AtomicU64>,
    }

    impl MockPlugin {
        fn new(name: &str) -> Self {
            Self {
                name: name.to_string(),
                tree_entries: None,
            }
        }

        fn with_tree_entries(name: &str, entries: Vec<TreeEntry>) -> Self {
            Self {
                name: name.to_string(),
                tree_entries: Some(entries),
            }
        }
    }

    #[async_trait]
    impl ServicePlugin for CountingPlugin {
        fn name(&self) -> &str {
            "counting"
        }

        fn readme(&self) -> &str {
            "Counting plugin for cache tests"
        }

        async fn validate(&self, _config: &PluginConfig) -> Result<()> {
            Ok(())
        }

        async fn initialize(&self, _config: PluginConfig) -> Result<Box<dyn FileSystem>> {
            Ok(Box::new(CountingFs {
                reads: self.reads.clone(),
            }))
        }

        fn config_params(&self) -> &[super::super::types::ConfigParameter] {
            &[]
        }
    }

    #[async_trait]
    impl FileSystem for CountingFs {
        async fn create(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn mkdir(&self, _path: &str, _mode: u32) -> Result<()> {
            Ok(())
        }

        async fn remove(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn remove_all(&self, _path: &str) -> Result<()> {
            Ok(())
        }

        async fn read(&self, path: &str, _offset: u64, _size: u64) -> Result<Vec<u8>> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            Ok(format!("backend:{path}").into_bytes())
        }

        async fn write(
            &self,
            _path: &str,
            data: &[u8],
            _offset: u64,
            _flags: WriteFlag,
        ) -> Result<u64> {
            Ok(data.len() as u64)
        }

        async fn read_dir(
            &self,
            _path: &str,
            _offset: Option<usize>,
            _limit: Option<usize>,
            _sort_by: Option<crate::core::ListSortBy>,
            _sort_order: Option<crate::core::SortOrder>,
        ) -> Result<Vec<FileInfo>> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            Ok(vec![])
        }

        async fn stat(&self, path: &str) -> Result<FileInfo> {
            Ok(FileInfo::new_file(path.to_string(), 0, 0o644))
        }

        async fn rename(&self, _old_path: &str, _new_path: &str) -> Result<()> {
            Ok(())
        }

        async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
            Ok(())
        }
    }

    #[async_trait]
    impl ServicePlugin for MockPlugin {
        fn name(&self) -> &str {
            &self.name
        }

        fn readme(&self) -> &str {
            "Mock plugin for testing"
        }

        async fn validate(&self, _config: &PluginConfig) -> Result<()> {
            Ok(())
        }

        async fn initialize(&self, _config: PluginConfig) -> Result<Box<dyn FileSystem>> {
            if let Some(ref entries) = self.tree_entries {
                Ok(Box::new(MockFS::with_tree_entries(
                    &self.name,
                    entries.clone(),
                )))
            } else {
                Ok(Box::new(MockFS::new(&self.name)))
            }
        }

        fn config_params(&self) -> &[super::super::types::ConfigParameter] {
            &[]
        }
    }

    /// Create a MountableFS with one registered and mounted mock plugin.
    async fn mounted_mock(name: &str, mount_path: &str) -> MountableFS {
        let mfs = MountableFS::new();
        mfs.register_plugin(MockPlugin::new(name)).await;
        mfs.mount(test_config(name, mount_path)).await.unwrap();
        mfs
    }

    /// Create a MountableFS with two mounted mock plugins.
    async fn mounted_two_mocks() -> MountableFS {
        let mfs = MountableFS::new();
        for (name, mount_path) in [("mock1", "/fs1"), ("mock2", "/fs2")] {
            mfs.register_plugin(MockPlugin::new(name)).await;
            mfs.mount(test_config(name, mount_path)).await.unwrap();
        }
        mfs
    }

    /// Attach a test pathlock manager so multi-write mounts can be constructed.
    async fn with_test_pathlock_manager(mfs: Arc<MountableFS>) -> Arc<MountableFS> {
        use crate::lock::{
            MemoryPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider,
        };

        let provider: Arc<dyn PathLockProvider> = Arc::new(MemoryPathLockProvider::new());
        let manager = Arc::new(PathLockManager::new(
            mfs.clone() as Arc<dyn FileSystem>,
            provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager).await;
        mfs
    }

    #[test]
    fn test_normalize_path() {
        assert_eq!(normalize_path("/test"), "/test");
        assert_eq!(normalize_path("/test/"), "/test");
        assert_eq!(normalize_path("test"), "/test");
        assert_eq!(normalize_path("/"), "/");
        assert_eq!(normalize_path(""), "/");
    }

    #[tokio::test]
    async fn test_mountable_fs_creation() {
        let mfs = Arc::new(MountableFS::new());
        let mounts = mfs.list_mounts().await;
        assert!(mounts.is_empty());
    }

    #[tokio::test]
    async fn test_mount_and_unmount() {
        let mfs = MountableFS::new();

        // Register plugin
        mfs.register_plugin(MockPlugin::new("mock")).await;

        // Mount filesystem
        let config = test_config("mock", "/mock");

        assert!(mfs.mount(config).await.is_ok());

        // Check mount list
        let mounts = mfs.list_mounts().await;
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0].0, "/mock");
        assert_eq!(mounts[0].1, "mock");

        // Unmount
        assert!(mfs.unmount("/mock").await.is_ok());

        // Check mount list is empty
        let mounts = mfs.list_mounts().await;
        assert!(mounts.is_empty());
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn mount_wraps_backend_with_cache_when_configured() {
        use crate::cache_runtime::CacheRuntime;

        let reads = Arc::new(AtomicU64::new(0));
        let mfs = MountableFS::with_cache_runtime(CacheRuntime::memory(), "mount-test");
        mfs.register_plugin(CountingPlugin {
            reads: reads.clone(),
        })
        .await;

        let config = PluginConfig::single_backend("counting", "/cached", HashMap::new());

        mfs.mount(config).await.unwrap();
        reads.store(0, Ordering::Relaxed);

        assert!(mfs
            .read_dir("/cached", None, None, None, None)
            .await
            .unwrap()
            .is_empty());
        assert!(mfs
            .read_dir("/cached", None, None, None, None)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(reads.load(Ordering::Relaxed), 1);
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn queuefs_mount_bypasses_cache_even_when_cache_is_configured() {
        use crate::cache_runtime::{CacheRuntime, MemoryMockProvider};
        use crate::plugins::QueueFSPlugin;

        let provider = Arc::new(MemoryMockProvider::new());
        let mfs = MountableFS::with_cache_runtime(
            CacheRuntime::memory_with_provider(provider.clone()),
            "queue-cache-test",
        );
        mfs.register_plugin(QueueFSPlugin::new()).await;
        mfs.mount(PluginConfig::single_backend(
            "queuefs",
            "/queue",
            HashMap::new(),
        ))
        .await
        .unwrap();
        mfs.mkdir("/queue/Embedding", 0o755).await.unwrap();

        assert_eq!(mfs.read("/queue/Embedding/size", 0, 0).await.unwrap(), b"0");
        mfs.write(
            "/queue/Embedding/enqueue",
            br#"{"id":"one"}"#,
            0,
            WriteFlag::Create,
        )
        .await
        .unwrap();

        assert_eq!(
            mfs.read("/queue/Embedding/size", 0, 0).await.unwrap(),
            b"1",
            "queuefs size is dynamic and must not be served from cache"
        );
        assert!(
            provider.keys().await.is_empty(),
            "queuefs control filesystem should not populate shared cache"
        );
    }

    /// Verifies service shutdown leaves multi-write workers to process teardown.
    #[tokio::test]
    async fn shutdown_does_not_stop_multiwrite_runtime() {
        use crate::lock::MemoryPathLockProvider;

        let primary = tempfile::tempdir().unwrap();
        let backup_a = tempfile::tempdir().unwrap();
        let backup_b = tempfile::tempdir().unwrap();
        let config = local_multiwrite_test_config(
            primary.path(),
            [("backup-a", backup_a.path()), ("backup-b", backup_b.path())],
        );
        let mfs =
            mount_local_multiwrite_for_test(config, Arc::new(MemoryPathLockProvider::new())).await;
        let mount = mfs.mounts.read().await.get("/local").unwrap().clone();

        mfs.shutdown().await.unwrap();

        assert_eq!(
            MountableFS::as_multiwrite(&mount.fs)
                .unwrap()
                .background_task_count(),
            1
        );
    }

    #[tokio::test]
    async fn account_root_pathlock_sidecar_bypasses_multiwrite_account_resolution() {
        use crate::core::{FsContextInner, FS_CTX};
        use crate::lock::{
            FilesystemPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider,
        };
        use crate::plugins::LocalFSPlugin;

        let primary = tempfile::tempdir().unwrap();
        let backup = tempfile::tempdir().unwrap();
        let mfs = Arc::new(MountableFS::new());
        mfs.register_plugin(LocalFSPlugin::new()).await;
        let lock_fs: Arc<dyn FileSystem> = mfs.clone();
        let lock_provider: Arc<dyn PathLockProvider> =
            Arc::new(FilesystemPathLockProvider::new(lock_fs.clone(), 30.0));
        let manager = Arc::new(PathLockManager::new(
            lock_fs,
            lock_provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager.clone()).await;

        let mut config = multiwrite_test_config("localfs", "localfs", "/local");
        config.params.insert(
            "local_dir".to_string(),
            ConfigValue::String(primary.path().to_string_lossy().into_owned()),
        );
        config.backups.as_mut().unwrap().items[0].params = serde_json::json!({
            "local_dir": backup.path().to_string_lossy(),
        });
        mfs.mount(config).await.unwrap();
        mfs.mkdir("/local/accountzhanghe", 0o755).await.unwrap();
        mfs.mkdir("/local/other", 0o755).await.unwrap();

        let account_ctx = Arc::new(FsContextInner::new("accountzhanghe"));
        let lease = FS_CTX
            .scope(account_ctx.clone(), async {
                manager
                    .acquire_tree("/local/accountzhanghe", Duration::ZERO, None)
                    .await
            })
            .await
            .unwrap();

        let primary_has_sidecar = std::fs::read_dir(primary.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".exact.ovlock.accountzhanghe.")
        });
        let backup_has_sidecar = std::fs::read_dir(backup.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".exact.ovlock.accountzhanghe.")
        });
        assert!(primary_has_sidecar);
        assert!(!backup_has_sidecar);

        let error = FS_CTX
            .scope(
                account_ctx,
                mfs.write("/local/other/file.md", b"must fail", 0, WriteFlag::Create),
            )
            .await
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("conflicts with context account 'accountzhanghe'"));

        manager.release(&lease).await.unwrap();
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn shutdown_reaches_cache_queuefs_through_stats_wrapper() {
        use crate::cache_runtime::{CacheRuntime, MemoryMockProvider, ScriptResult, ScriptValue};
        use crate::plugins::QueueFSPlugin;

        let provider = Arc::new(MemoryMockProvider::new().with_script_handler(|request| {
            if request.script_id == "queuefs.release_recovery_leader.v1" {
                return ScriptResult::encode(&ScriptValue::Integer(1));
            }
            panic!(
                "script execution is outside this shutdown test's scope: {}",
                request.script_id
            )
        }));
        let runtime = CacheRuntime::memory_with_provider(provider.clone());
        let mfs = MountableFS::new();
        mfs.register_plugin(QueueFSPlugin::with_cache_runtime(runtime))
            .await;
        let mut params = HashMap::new();
        params.insert("backend".into(), ConfigValue::String("cache".into()));
        params.insert(
            "service_name".into(),
            ConfigValue::String("mountable-shutdown-test".into()),
        );
        mfs.mount(PluginConfig::single_backend("queuefs", "/queue", params))
            .await
            .unwrap();

        assert_eq!(provider.keys().await.len(), 1);
        mfs.shutdown().await.unwrap();
        assert!(provider.keys().await.is_empty());
    }

    #[tokio::test]
    async fn copy_within_mount_rejects_uncovered_lease() {
        use crate::core::{FsContextInner, PathLockContext, FS_CTX};
        use crate::lock::{
            MemoryPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider,
        };
        use crate::plugins::MemFSPlugin;

        let mfs = Arc::new(MountableFS::new());
        mfs.register_plugin(MemFSPlugin).await;
        mfs.mount(test_config("memfs", "/local")).await.unwrap();
        mfs.mkdir("/local/src", 0o755).await.unwrap();
        mfs.mkdir("/local/dst", 0o755).await.unwrap();
        mfs.write("/local/src/a.md", b"content", 0, WriteFlag::Create)
            .await
            .unwrap();
        let provider: Arc<dyn PathLockProvider> = Arc::new(MemoryPathLockProvider::new());
        let manager = Arc::new(PathLockManager::new(
            mfs.clone() as Arc<dyn FileSystem>,
            provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager.clone()).await;
        let outer = manager
            .acquire_exact("/local/dst", std::time::Duration::ZERO, None)
            .await
            .unwrap();
        let ctx = Arc::new(FsContextInner::with_pathlock(
            "tenant",
            PathLockContext {
                lease_ref: Some(outer.lease.lease_ref.clone()),
                disable_auto_pathlock: false,
            },
        ));

        let result = FS_CTX
            .scope(ctx, async {
                mfs.copy_within_mount("/local/src/a.md", "/local/dst/a.md")
                    .await
            })
            .await;

        assert!(result
            .unwrap_err()
            .to_string()
            .contains("does not cover the requested operation"));
        manager.release(&outer).await.unwrap();
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn copy_within_mount_overwrite_invalidates_cached_destination() {
        use crate::cache_runtime::{CacheRuntime, MemoryMockProvider};
        use crate::plugins::MemFSPlugin;
        use std::time::Duration;

        let cache_provider = Arc::new(MemoryMockProvider::new());
        let mfs = with_test_pathlock_manager(Arc::new(MountableFS::with_cache_runtime(
            CacheRuntime::memory_with_provider(cache_provider.clone()),
            "copy-cache-test",
        )))
        .await;
        mfs.register_plugin(MemFSPlugin).await;
        mfs.mount(test_config("memfs", "/local")).await.unwrap();
        mfs.mkdir("/local/dir", 0o755).await.unwrap();
        mfs.write("/local/dir/a.md", b"new-content", 0, WriteFlag::Create)
            .await
            .unwrap();
        mfs.write("/local/dir/b.md", b"old", 0, WriteFlag::Create)
            .await
            .unwrap();

        assert_eq!(mfs.read("/local/dir/b.md", 0, 0).await.unwrap(), b"old");
        assert_eq!(
            mfs.read_dir("/local/dir", None, None, None, None)
                .await
                .unwrap()
                .into_iter()
                .find(|entry| entry.name == "b.md")
                .unwrap()
                .size,
            3
        );

        let expected_unlinks = cache_provider.unlink_count() + 1;
        assert!(mfs
            .copy_within_mount("/local/dir/a.md", "/local/dir/b.md")
            .await
            .unwrap());
        for _ in 0..50 {
            if cache_provider.unlink_count() >= expected_unlinks {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            cache_provider.unlink_count() >= expected_unlinks,
            "copy invalidation did not run"
        );

        let copied = mfs.read("/local/dir/b.md", 0, 0).await.unwrap();
        let copied_size = mfs
            .read_dir("/local/dir", None, None, None, None)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.name == "b.md")
            .unwrap()
            .size;
        assert_eq!(copied, b"new-content");
        assert_eq!(copied_size, b"new-content".len() as u64);
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn encrypted_mount_caches_ciphertext_below_account_validation() {
        use crate::cache_runtime::{CacheRuntime, MemoryMockProvider};
        use crate::core::{FsContextInner, FS_CTX};
        use crate::lock::{
            MemoryPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider,
        };
        use crate::plugins::MemFSPlugin;

        let cache_provider = Arc::new(MemoryMockProvider::new());
        let cache_runtime = CacheRuntime::memory_with_provider(cache_provider.clone());
        let mfs = Arc::new(MountableFS::with_cache_runtime(
            cache_runtime.clone(),
            "encrypted-mount-test",
        ));
        mfs.register_plugin(MemFSPlugin).await;
        mfs.set_encryption_config(Some([9u8; 32]), Some(1)).await;
        let pathlock_provider: Arc<dyn PathLockProvider> = Arc::new(MemoryPathLockProvider::new());
        let manager = Arc::new(PathLockManager::new(
            mfs.clone() as Arc<dyn FileSystem>,
            pathlock_provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager).await;
        mfs.mount(test_config("memfs", "/local")).await.unwrap();
        mfs.mkdir("/local/shared", 0o755).await.unwrap();

        let tenant_a = Arc::new(FsContextInner::new("tenant-a"));
        let tenant_b = Arc::new(FsContextInner::new("tenant-b"));
        FS_CTX
            .scope(tenant_a.clone(), async {
                mfs.write(
                    "/local/shared/doc.md",
                    b"tenant-a-secret",
                    0,
                    WriteFlag::Create,
                )
                .await
                .unwrap();
            })
            .await;

        assert_eq!(
            FS_CTX
                .scope(tenant_a, mfs.read("/local/shared/doc.md", 0, 0))
                .await
                .unwrap(),
            b"tenant-a-secret"
        );
        assert!(
            FS_CTX
                .scope(tenant_b, mfs.read("/local/shared/doc.md", 0, 0))
                .await
                .is_err(),
            "a different account must not receive cached plaintext"
        );
        assert!(
            mfs.read("/local/shared/doc.md", 0, 0).await.is_err(),
            "missing account context must not receive cached plaintext"
        );

        assert!(
            cache_provider
                .keys()
                .await
                .into_iter()
                .all(|key| !key.contains(":file:")),
            "file reads should not populate legacy file cache objects"
        );
    }

    #[tokio::test]
    async fn test_mount_duplicate_error() {
        let mfs = Arc::new(MountableFS::new());
        mfs.register_plugin(MockPlugin::new("mock")).await;

        let config = test_config("mock", "/mock");

        // First mount should succeed
        assert!(mfs.mount(config.clone()).await.is_ok());

        // Second mount at same path should fail
        let result = mfs.mount(config).await;
        assert!(result.is_err());
        assert!(matches!(result.unwrap_err(), Error::MountPointExists(_)));
    }

    #[tokio::test]
    async fn test_unmount_not_found() {
        let mfs = MountableFS::new();

        let result = mfs.unmount("/nonexistent").await;
        assert!(result.is_err());
        assert!(matches!(result.unwrap_err(), Error::MountPointNotFound(_)));
    }

    #[tokio::test]
    async fn test_filesystem_operations() {
        let mfs = mounted_mock("mock", "/mock").await;

        // Test read operation
        let data = mfs.read("/mock/test.txt", 0, 0).await.unwrap();
        assert_eq!(data, b"mock");

        // Test write operation
        let written = mfs
            .write("/mock/test.txt", b"hello", 0, WriteFlag::Create)
            .await
            .unwrap();
        assert_eq!(written, 5);

        // Test stat operation
        let info = mfs.stat("/mock/test.txt").await.unwrap();
        assert_eq!(info.name, "/test.txt");
    }

    #[tokio::test]
    async fn test_path_routing() {
        let mfs = mounted_two_mocks().await;

        // Test routing to different filesystems
        let data1 = mfs.read("/fs1/file.txt", 0, 0).await.unwrap();
        assert_eq!(data1, b"mock1");

        let data2 = mfs.read("/fs2/file.txt", 0, 0).await.unwrap();
        assert_eq!(data2, b"mock2");
    }

    #[tokio::test]
    async fn test_rename_across_mounts_error() {
        let mfs = mounted_two_mocks().await;

        // Try to rename across different mounts - should fail
        let result = mfs.rename("/fs1/file.txt", "/fs2/file.txt").await;
        assert!(result.is_err());
        assert!(matches!(result.unwrap_err(), Error::InvalidOperation(_)));
    }

    #[tokio::test]
    async fn test_concurrent_operations() {
        use tokio::task;

        let mfs = Arc::new(mounted_mock("mock", "/mock").await);

        // Spawn multiple concurrent read operations
        let mut handles = vec![];
        for i in 0..10 {
            let mfs_clone = Arc::clone(&mfs);
            let handle = task::spawn(async move {
                let path = format!("/mock/file{}.txt", i);
                mfs_clone.read(&path, 0, 0).await
            });
            handles.push(handle);
        }

        // Wait for all operations to complete
        for handle in handles {
            let result = handle.await.unwrap();
            assert!(result.is_ok());
            assert_eq!(result.unwrap(), b"mock");
        }
    }

    #[tokio::test]
    async fn test_concurrent_mount_unmount() {
        use tokio::task;

        let mfs = Arc::new(MountableFS::new());

        // Register multiple plugins
        for i in 0..5 {
            mfs.register_plugin(MockPlugin::new(&format!("mock{}", i)))
                .await;
        }

        // Spawn concurrent mount operations
        let mut handles = vec![];
        for i in 0..5 {
            let mfs_clone = Arc::clone(&mfs);
            let handle = task::spawn(async move {
                let config = test_config(&format!("mock{}", i), &format!("/mock{}", i));
                mfs_clone.mount(config).await
            });
            handles.push(handle);
        }

        // Wait for all mounts to complete
        for handle in handles {
            let result = handle.await.unwrap();
            assert!(result.is_ok());
        }

        // Verify all mounts
        let mounts = mfs.list_mounts().await;
        assert_eq!(mounts.len(), 5);

        // Concurrent unmount
        let mut handles = vec![];
        for i in 0..5 {
            let mfs_clone = Arc::clone(&mfs);
            let handle =
                task::spawn(async move { mfs_clone.unmount(&format!("/mock{}", i)).await });
            handles.push(handle);
        }

        // Wait for all unmounts
        for handle in handles {
            let result = handle.await.unwrap();
            assert!(result.is_ok());
        }

        // Verify all unmounted
        let mounts = mfs.list_mounts().await;
        assert!(mounts.is_empty());
    }

    #[tokio::test]
    async fn test_grep_routes_to_plugin() {
        let mfs = mounted_mock("mock", "/mock").await;

        let result = mfs
            .grep("/mock/a.txt", "foo", GrepOptions::default())
            .await
            .unwrap();

        assert_eq!(result.count, 1);
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].file, "/a.txt");
        assert_eq!(result.matches[0].line, 1);
        assert_eq!(result.matches[0].content, "foo");
    }

    /// Verify a cache miss uses the mounted plugin's grep implementation.
    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn test_cached_grep_routes_to_plugin() {
        let mfs =
            MountableFS::with_cache_runtime(crate::cache_runtime::CacheRuntime::memory(), "grep");
        mfs.register_plugin(MockPlugin::new("mock")).await;
        mfs.mount(test_config("mock", "/mock")).await.unwrap();

        let result = mfs
            .grep("/mock/a.txt", "foo", GrepOptions::default())
            .await
            .unwrap();
        assert_eq!(result.count, 1);
        assert_eq!(result.matches[0].content, "foo");
    }

    fn make_tree_entry(path: &str, rel_path: &str, name: &str, is_dir: bool) -> TreeEntry {
        TreeEntry {
            path: path.to_string(),
            rel_path: rel_path.to_string(),
            info: if is_dir {
                FileInfo::new_dir(name.to_string(), 0o755)
            } else {
                FileInfo::new_file(name.to_string(), 100, 0o644)
            },
            extra: HashMap::new(),
        }
    }

    #[tokio::test]
    async fn test_read_dir_sorts_dirs_first_then_name() {
        let mfs = MountableFS::new();
        let plugin = MockPlugin::with_tree_entries(
            "sorted",
            vec![
                make_tree_entry("/b.txt", "b.txt", "b.txt", false),
                make_tree_entry("/A.txt", "A.txt", "A.txt", false),
                make_tree_entry("/c", "c", "c", true),
                make_tree_entry("/B", "B", "B", true),
                make_tree_entry("/.path.ovlock", ".path.ovlock", ".path.ovlock", false),
                make_tree_entry("/.sync_log.json", ".sync_log.json", ".sync_log.json", false),
                make_tree_entry("/.redirect.json", ".redirect.json", ".redirect.json", false),
            ],
        );
        mfs.register_plugin(plugin).await;
        mfs.mount(test_config("sorted", "/sorted")).await.unwrap();

        let names: Vec<String> = mfs
            .read_dir("/sorted", None, None, None, None)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();

        assert_eq!(names, vec!["B", "c", "A.txt", "b.txt"]);

        // Upgrade leftovers remain available for migration, but not to business callers.
        let internal_names: Vec<String> = mfs
            .read_internal_dir("/sorted")
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert!(internal_names.iter().any(|name| name == ".sync_log.json"));
        assert!(internal_names.iter().any(|name| name == ".redirect.json"));

        let page: Vec<String> = mfs
            .read_dir(
                "/sorted",
                Some(1),
                Some(2),
                Some(crate::core::ListSortBy::Name),
                Some(crate::core::SortOrder::Desc),
            )
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(page, vec!["B", "b.txt"]);
    }

    #[tokio::test]
    async fn test_tree_directory_no_mount_returns_error() {
        let mfs = MountableFS::new();
        let result = mfs
            .tree_directory(
                "/nonexistent/subdir",
                false,
                None,
                None,
                None,
                None,
                None,
                false,
            )
            .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_tree_directory_path_rewriting() {
        let mfs = MountableFS::new();
        let plugin = MockPlugin::with_tree_entries(
            "rewrite",
            vec![make_tree_entry(
                "/sub/file.txt",
                "sub/file.txt",
                "file.txt",
                false,
            )],
        );
        mfs.register_plugin(plugin).await;
        mfs.mount(test_config("rewrite", "/rewrite")).await.unwrap();

        let result = mfs
            .tree_directory("/rewrite/sub", false, None, None, None, None, None, false)
            .await
            .unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].path, "/rewrite/sub/file.txt");
        assert_eq!(result[0].rel_path, "sub/file.txt");
    }

    #[tokio::test]
    async fn test_tree_directory_rel_path_unchanged_by_routing() {
        let mfs = MountableFS::new();
        let plugin = MockPlugin::with_tree_entries(
            "relpath",
            vec![make_tree_entry("/a/b/c.txt", "a/b/c.txt", "c.txt", false)],
        );
        mfs.register_plugin(plugin).await;
        mfs.mount(test_config("relpath", "/local/test_account"))
            .await
            .unwrap();

        let result = mfs
            .tree_directory(
                "/local/test_account/a",
                false,
                None,
                None,
                None,
                None,
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].path, "/local/test_account/a/b/c.txt");
        assert_eq!(result[0].rel_path, "a/b/c.txt");
    }

    async fn mount_local_for_candidate_grep(
        fs: &MountableFS,
        path: &str,
        dir: &std::path::Path,
        parallel: bool,
    ) {
        use crate::core::ConfigValue;
        fs.mount(PluginConfig::single_backend(
            "localfs",
            path,
            HashMap::from([
                ("local_dir".to_owned(), ConfigValue::String(dir.to_string_lossy().into_owned())),
                ("parallel_grep".to_owned(), ConfigValue::Bool(parallel)),
            ]),
        ))
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn grep_files_mixed_mounts_share_one_serial_limit() {
        use crate::plugins::{LocalFSPlugin, MemFSPlugin};

        let fs = Arc::new(MountableFS::new());
        fs.register_plugin(LocalFSPlugin::new()).await;
        fs.register_plugin(MemFSPlugin).await;
        let root = tempfile::tempdir().unwrap();
        mount_local_for_candidate_grep(&fs, "/local", root.path(), true).await;
        fs.mount(test_config("memfs", "/local/remote")).await.unwrap();
        std::fs::create_dir(root.path().join("sub")).unwrap();
        std::fs::write(root.path().join("sub/hidden.md"), "hit outside candidates").unwrap();
        std::fs::write(root.path().join("first.md"), "hit local").unwrap();
        std::fs::write(root.path().join("last.md"), "hit skipped").unwrap();
        fs.write("/local/remote/next.md", b"before\nhit remote\nhit extra", 0, WriteFlag::Create)
            .await.unwrap();

        let candidates = ["/local/sub", "/local/first.md", "/local/remote/next.md", "/local/last.md"]
            .map(str::to_owned);
        let out = fs.grep_files(&candidates, r"^hit.*$", GrepOptions {
            node_limit: Some(2), ..GrepOptions::default()
        }).await.unwrap();
        assert_eq!(out.files_scanned, 3);
        assert_eq!(out.result.count, 2);
        assert_eq!(out.result.matches[0].file, "/local/first.md");
        assert_eq!(out.result.matches[1].file, "/local/remote/next.md");
        assert_eq!(out.result.matches[1].content, "hit remote");
        assert_eq!(out.result.matches[1].line, 2);
    }

    #[tokio::test]
    async fn grep_files_local_uses_native_line_matching() {
        use crate::plugins::LocalFSPlugin;

        let fs = Arc::new(MountableFS::new());
        fs.register_plugin(LocalFSPlugin::new()).await;
        let root = tempfile::tempdir().unwrap();
        mount_local_for_candidate_grep(&fs, "/local", root.path(), true).await;
        let candidates = ["/local/a.md", "/local/b.md"].map(str::to_owned);
        std::fs::write(root.path().join("a.md"), "before\rhit\u{2028}after").unwrap();
        std::fs::write(root.path().join("b.md"), "before\nhit\nafter").unwrap();

        for max_threads in [1, 2] {
            let options = GrepOptions {
                max_threads: Some(max_threads), before_context: 1, after_context: 1,
                ..GrepOptions::default()
            };
            let out = fs.clone().grep_files(&candidates, "^hit$", options).await.unwrap();
            assert_eq!(out.files_scanned, 2);
            assert_eq!(out.result.count, 1);
            let hit = &out.result.matches[0];
            assert_eq!(hit.file, candidates[1]);
            assert_eq!(hit.line, 2);
            assert_eq!(hit.before_context.as_ref().unwrap()[0].content, "before");
            assert_eq!(hit.after_context.as_ref().unwrap()[0].content, "after");
            assert!(fs.clone().grep_files(&candidates, r"^hit$|\n", options).await.is_err());
        }
    }

    #[tokio::test]
    async fn grep_files_parallel_local_mounts_decrypt_and_share_limit() {
        use crate::core::{FsContextInner, FS_CTX};
        use crate::lock::{MemoryPathLockProvider, PathLockConfig};
        use crate::plugins::LocalFSPlugin;
        use std::sync::{Condvar, Mutex};

        let fs = Arc::new(MountableFS::new());
        fs.register_plugin(LocalFSPlugin::new()).await;
        fs.set_encryption_config(Some([9; 32]), Some(1)).await;
        let manager = Arc::new(PathLockManager::new(
            fs.clone(), Arc::new(MemoryPathLockProvider::new()), PathLockConfig::default(),
        ));
        fs.set_pathlock_manager(manager).await;
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        mount_local_for_candidate_grep(&fs, "/local", root.path(), true).await;
        mount_local_for_candidate_grep(&fs, "/local/other", other.path(), true).await;
        FS_CTX.scope(Arc::new(FsContextInner::new("tenant")), async {
            let candidates = ["/local/a.md".to_owned(), "/local/other/b.md".to_owned()];
            let text = "before\r\nhit\nafter";
            for path in &candidates {
                fs.write(path, text.as_bytes(), 0, WriteFlag::Create).await.unwrap();
            }
            let gate = Arc::new((Mutex::new(0), Condvar::new()));
            let callback: GrepContentCallback = Arc::new(move |_, content| {
                assert_eq!(content, text.as_bytes());
                let (lock, ready) = &*gate;
                let mut started = lock.lock().unwrap();
                *started += 1;
                ready.notify_all();
                let (started, _) = ready.wait_timeout_while(
                    started, Duration::from_secs(5), |n| *n < 2,
                ).unwrap();
                assert_eq!(*started, 2, "both scans should run concurrently");
                Ok(content)
            });
            let out = fs.clone().grep_files(&candidates, "^hit$", GrepOptions {
                node_limit: Some(1), max_threads: Some(2),
                before_context: 1, after_context: 1,
                content_callbacks: &[callback], ..GrepOptions::default()
            }).await.unwrap();
            assert_eq!(out.files_scanned, 2);
            assert_eq!(out.result.count, 1);
            let hit = &out.result.matches[0];
            assert!(candidates.contains(&hit.file));
            assert_eq!(hit.line, 2);
            assert_eq!(hit.before_context.as_ref().unwrap()[0].content, "before");
            assert_eq!(hit.after_context.as_ref().unwrap()[0].content, "after");

            // Keep the storage envelope recognizable but make authentication fail.
            let bad_path = other.path().join("b.md");
            let mut encrypted = std::fs::read(&bad_path).unwrap();
            *encrypted.last_mut().unwrap() ^= 1;
            std::fs::write(bad_path, encrypted).unwrap();
            for max_threads in [1, 2] {
                let out = fs.clone().grep_files(&candidates, "hit", GrepOptions {
                    max_threads: Some(max_threads), ..GrepOptions::default()
                }).await.unwrap();
                assert_eq!(out.files_scanned, 2);
                assert_eq!(out.result.count, 1);
                assert_eq!(out.result.matches[0].file, candidates[0]);
            }
            assert!(fs.grep(&candidates[1], "hit", GrepOptions::default()).await.is_err());
        }).await;
    }

    #[tokio::test]
    async fn test_single_backend_mount_wraps_stats_outside_encryption() {
        use crate::lock::{
            MemoryPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider,
        };
        use crate::plugins::MemFSPlugin;

        let mfs = Arc::new(MountableFS::new());
        mfs.register_plugin(MemFSPlugin).await;
        mfs.set_encryption_config(Some([9u8; 32]), Some(1)).await;
        let provider: Arc<dyn PathLockProvider> = Arc::new(MemoryPathLockProvider::new());
        let manager = Arc::new(PathLockManager::new(
            mfs.clone() as Arc<dyn FileSystem>,
            provider,
            PathLockConfig::default(),
        ));
        mfs.set_pathlock_manager(manager).await;

        mfs.mount(test_config("memfs", "/mock")).await.unwrap();

        let mounts = mfs.mounts.read().await;
        let mount_info = mounts.get("/mock").expect("mounted entry should exist");
        let wrapped = (mount_info.fs.as_ref() as &dyn std::any::Any)
            .downcast_ref::<StatsWrappedFS>()
            .expect("stats wrapper should be outermost");
        assert!(
            (wrapped.inner_fs().as_ref() as &dyn std::any::Any)
                .downcast_ref::<EncryptionWrappedFS>()
                .is_some(),
            "single-backend encrypted mount should place encryption under stats"
        );
        drop(mounts);

        assert!(matches!(
            mfs.read("/mock/missing", 0, 0).await,
            Err(Error::NotFound(_))
        ));
        let metrics = mfs.metrics().await.unwrap();
        let error = metrics
            .iter()
            .find(|metric| {
                metric.name == "ragfs_operation_errors_total"
                    && metric.labels.get("operation").map(String::as_str) == Some("read")
                    && metric.labels.get("error_kind").map(String::as_str) == Some("not_found")
            })
            .expect("failed reads must be exported by error kind");
        assert!(matches!(
            error.value,
            crate::metrics::RagfsMetricValue::Counter { value: 1, .. }
        ));
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn cached_multiwrite_mount_preserves_encryption_pathlock_detection() {
        use crate::cache_runtime::CacheRuntime;
        use crate::core::EncryptionConfig;
        use crate::plugins::MemFSPlugin;

        let mfs = with_test_pathlock_manager(Arc::new(MountableFS::with_cache_runtime(
            CacheRuntime::memory(),
            "cached-mw-pathlock-test",
        )))
        .await;
        mfs.register_plugin(MemFSPlugin).await;
        mfs.set_encryption_config(Some([9u8; 32]), Some(1)).await;

        let mut config = multiwrite_test_config("memfs", "memfs", "/local");
        config.server_encryption_enabled = true;
        config.primary_encryption_enabled = true;
        config.backups.as_mut().unwrap().items[0].encryption =
            Some(EncryptionConfig { enabled: true });
        mfs.mount(config).await.unwrap();

        assert!(mfs.encryption_handles_pathlock("/local/file.md").await);
    }
}
