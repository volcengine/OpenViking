//! Standard RAGFS stack builder.
//!
//! Centralizes "register all built-in plugins + assemble the wrapper stack" so the binding has a
//! single construction path. Encryption is now applied per-backend inside `MountableFS::mount()`
//! (single backend) or `MountableFS::build_multi_write_fs()` (multi-write), so the global
//! `EncryptionWrappedFS` wrapper is removed from this builder.
//!
//! The top layer is always `StatsWrappedFS` so end-to-end timing (including crypto) is captured.
//! When pathlock is enabled, `PathLockWrappedFS` sits between `StatsWrappedFS` and `MountableFS`.

use std::sync::Arc;
#[cfg(feature = "cache")]
use std::collections::HashMap;
#[cfg(feature = "cache")]
use std::time::Duration;

use super::filesystem::FileSystem;
use super::mountable::MountableFS;
use super::stats_wrapper::StatsWrappedFS;

use super::errors::{Error, Result};
#[cfg(feature = "cache")]
use crate::cache_runtime::{
    CacheOperation, CacheRuntime, DynamicProviderConfig, RedisProviderConfig,
};

#[cfg(feature = "cache")]
use crate::lock::RedisPathLockProvider;
use crate::lock::{
    FilesystemPathLockProvider, MemoryPathLockProvider, PathLockConfig, PathLockManager,
    PathLockProvider, PathLockWrappedFS, SQLitePathLockProvider,
};

#[cfg(feature = "s3")]
use crate::plugins::S3FSPlugin;
use crate::plugins::{
    KVFSPlugin, LocalFSPlugin, MemFSPlugin, QueueFSPlugin, SQLFSPlugin, ServerInfoFSPlugin,
};

/// Sectioned binding configuration (mirrors the ov.conf sectioned layout).
///
/// New capabilities are added as new optional sections here, without changing
/// `build_default_stack`'s signature.
pub struct RagfsConfig {
    /// Encryption section: `None` → plaintext stack; `Some` → per-backend encryption wrapping.
    pub encryption: Option<EncryptionConfig>,
    /// PathLock configuration. OpenViking always requires PathLock to be present.
    pub pathlock: PathLockConfig,
}

impl Default for RagfsConfig {
    fn default() -> Self {
        Self {
            encryption: None,
            pathlock: PathLockConfig::default(),
        }
    }
}

/// Encryption section: root key fixed and immutable at construction time.
pub struct EncryptionConfig {
    /// 32-byte root key (L1).
    pub root_key: [u8; 32],
    /// Provider marker written into envelope headers.
    pub provider_type: u8,
}

/// Production providers supported by the shared CacheRuntime.
#[cfg(feature = "cache")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CacheRuntimeProviderConfig {
    /// Built-in Redis provider.
    Redis(RedisProviderConfig),
    /// Provider loaded from a versioned dynamic library.
    Dynamic(DynamicProviderConfig),
}

/// CacheFS-specific behavior layered over one shared Runtime.
#[cfg(feature = "cache")]
#[derive(Clone)]
pub struct CacheFsConfig {
    /// Whether mounted data filesystems are wrapped by CachedFileSystem.
    pub enabled: bool,
    /// Named Runtime selected for CacheFS.
    pub instance: String,
    /// OpenViking instance name used by CacheFS keys.
    pub service_name: String,
    /// Optional TTL override for query buckets on a shared Redis service.
    pub shared_redis_ttl: Option<Duration>,
}

#[cfg(feature = "cache")]
impl Default for CacheFsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            instance: "default".to_string(),
            service_name: String::new(),
            shared_redis_ttl: None,
        }
    }
}

/// Shared Runtime plus the business modules that opt into it.
#[cfg(feature = "cache")]
#[derive(Clone, Default)]
pub struct CacheStackConfig {
    /// Provider configurations keyed by Runtime instance name.
    pub instances: HashMap<String, CacheRuntimeProviderConfig>,
    /// CacheFS enablement.
    pub cachefs: CacheFsConfig,
}

/// The assembled stack handles returned by the builder.
pub struct RagfsStack {
    /// Mount manager (mount/unmount/list/stats/register_plugin live here).
    pub mountable: Arc<MountableFS>,
    /// Data entry point: `Stats(PathLock(Mountable))`.
    pub top: Arc<dyn FileSystem>,
    /// PathLock manager. OpenViking always constructs the stack with PathLock enabled.
    pub pathlock_manager: Arc<PathLockManager>,
    /// Named cache runtimes, present when cache instances were configured.
    #[cfg(feature = "cache")]
    pub cache_runtimes: HashMap<String, Arc<CacheRuntime>>,
}

impl RagfsStack {
    /// Return a configured cache Runtime by instance name.
    #[cfg(feature = "cache")]
    pub fn cache_runtime(&self, instance: &str) -> Result<Arc<CacheRuntime>> {
        require_runtime(&self.cache_runtimes, instance, "RagfsStack")
    }
}

/// Build the standard RAGFS stack.
///
/// Encryption config is forwarded to `MountableFS` so it can wrap individual backends
/// with `EncryptionWrappedFS` during `mount()`. The top is always `StatsWrappedFS`.
/// PathLockWrappedFS is always inserted between stats and mountable.
pub async fn build_default_stack(config: RagfsConfig) -> Result<RagfsStack> {
    let mountable = Arc::new(MountableFS::new());
    build_stack_with_mountable(config, mountable).await
}

/// Build the standard wrapper stack around an existing mount manager.
///
/// This is used by the binding's cache-aware mountable so cache and non-cache
/// construction share identical encryption and pathlock assembly.
pub async fn build_stack_with_mountable(
    config: RagfsConfig,
    mountable: Arc<MountableFS>,
) -> Result<RagfsStack> {
    #[cfg(feature = "cache")]
    return build_stack_with_mountable_and_runtime(config, mountable, HashMap::new()).await;

    #[cfg(not(feature = "cache"))]
    build_stack_with_mountable_and_runtime(config, mountable, None).await
}

#[cfg(feature = "cache")]
/// Build the standard stack and initialize configured named CacheRuntimes.
pub async fn build_configured_stack(
    config: RagfsConfig,
    cache: Option<CacheStackConfig>,
) -> Result<RagfsStack> {
    let Some(cache) = cache else {
        return build_default_stack(config).await;
    };
    let CacheStackConfig { instances, cachefs } = cache;
    let pathlock_uses_cache = config.pathlock.provider == "cache";
    if cachefs.enabled && cachefs.service_name.trim().is_empty() {
        return Err(Error::config(
            "cachefs service_name is required when CacheFS is enabled".to_string(),
        ));
    }
    if pathlock_uses_cache {
        let provider = instances
            .get(&config.pathlock.instance)
            .ok_or_else(|| {
                Error::config(format!(
                    "PathLock references unknown cache instance '{}'",
                    config.pathlock.instance
                ))
            })?;
        if !matches!(provider, CacheRuntimeProviderConfig::Redis(_)) {
            return Err(Error::config(format!(
                "cache-backed PathLock requires cache instance '{}' to use redis",
                config.pathlock.instance
            )));
        }
    }

    let mut runtimes = HashMap::with_capacity(instances.len());
    for (name, provider) in instances {
        let runtime = match provider {
            CacheRuntimeProviderConfig::Redis(provider) => CacheRuntime::redis(provider).await,
            CacheRuntimeProviderConfig::Dynamic(provider) => CacheRuntime::dynamic(provider).await,
        };
        let runtime = match runtime {
            Ok(runtime) => runtime,
            Err(error) => {
                close_cache_runtimes(&runtimes).await;
                return Err(Error::config(format!(
                    "cache instance '{name}' initialization failed: {error}"
                )));
            }
        };
        runtimes.insert(name, runtime);
    }

    let cachefs_runtime = if cachefs.enabled {
        let runtime = match require_runtime(&runtimes, &cachefs.instance, "CacheFS") {
            Ok(runtime) => runtime,
            Err(error) => {
                close_cache_runtimes(&runtimes).await;
                return Err(error);
            }
        };
        if let Err(error) = runtime
            .require_operations(&[
                CacheOperation::Hget,
                CacheOperation::Hset,
                CacheOperation::Expire,
                CacheOperation::Zadd,
                CacheOperation::Zscan,
                CacheOperation::ZrangeByScore,
                CacheOperation::Zrem,
                CacheOperation::Unlink,
                CacheOperation::ExecuteScript,
            ])
        {
            close_cache_runtimes(&runtimes).await;
            return Err(Error::config(format!("CacheFS provider is incompatible: {error}")));
        }
        Some(runtime)
    } else {
        None
    };
    let mountable = if let Some(runtime) = cachefs_runtime {
        Arc::new(MountableFS::with_cache_runtimes_and_shared_redis_ttl(
            runtimes.clone(),
            runtime,
            cachefs.service_name,
            cachefs.shared_redis_ttl,
        ))
    } else {
        Arc::new(MountableFS::with_cache_runtimes(runtimes.clone()))
    };
    let result = build_stack_with_mountable_and_runtime(config, mountable, runtimes.clone()).await;
    if result.is_err() {
        close_cache_runtimes(&runtimes).await;
    }
    result
}

#[cfg(feature = "cache")]
/// Return one Runtime selected by name for a configured cache consumer.
fn require_runtime(
    runtimes: &HashMap<String, Arc<CacheRuntime>>,
    instance: &str,
    consumer: &str,
) -> Result<Arc<CacheRuntime>> {
    runtimes.get(instance).cloned().ok_or_else(|| {
        Error::config(format!(
            "{consumer} references unknown cache instance '{instance}'"
        ))
    })
}

#[cfg(feature = "cache")]
/// Close every Runtime after stack construction fails.
async fn close_cache_runtimes(runtimes: &HashMap<String, Arc<CacheRuntime>>) {
    for runtime in runtimes.values() {
        let _ = runtime.close().await;
    }
}

async fn build_stack_with_mountable_and_runtime(
    config: RagfsConfig,
    mountable: Arc<MountableFS>,
    #[cfg(feature = "cache")] runtimes: HashMap<String, Arc<CacheRuntime>>,
    #[cfg(not(feature = "cache"))] _runtime: Option<()>,
) -> Result<RagfsStack> {
    #[cfg(feature = "cache")]
    register_builtin_plugins_with_runtimes(&mountable, runtimes.clone()).await;
    #[cfg(not(feature = "cache"))]
    register_builtin_plugins(&mountable).await;

    // Forward encryption config to MountableFS for per-backend wrapping.
    if let Some(enc) = &config.encryption {
        mountable
            .set_encryption_config(Some(enc.root_key), Some(enc.provider_type))
            .await;
    }

    let provider: Arc<dyn PathLockProvider> = match config.pathlock.provider.as_str() {
        "filesystem" => Arc::new(FilesystemPathLockProvider::new(
            mountable.clone() as Arc<dyn FileSystem>,
            config.pathlock.lock_expire_secs,
        )),
        "memory" => Arc::new(MemoryPathLockProvider::new()),
        #[cfg(feature = "postgres")]
        "postgres" => {
            let variable = config.pathlock.postgres_dsn_env.clone().ok_or_else(|| {
                Error::config("pathlock.postgres_dsn_env is required for PostgreSQL PathLock")
            })?;
            let namespace = config.pathlock.service_name.clone().ok_or_else(|| {
                Error::config("pathlock.service_name is required for PostgreSQL PathLock")
            })?;
            let expire_secs = config.pathlock.lock_expire_secs;
            let provider = tokio::task::spawn_blocking(move || {
                crate::lock::PostgresPathLockProvider::from_env(&variable, &namespace, expire_secs)
            })
            .await
            .map_err(|_| Error::config("PostgreSQL PathLock initialization worker failed"))?
            .map_err(|error| Error::config(error.to_string()))?;
            Arc::new(provider)
        }
        "sqlite" => {
            let path = config.pathlock.sqlite_path.as_deref().ok_or_else(|| {
                Error::config("pathlock.sqlite_path is required for SQLite PathLock")
            })?;
            let namespace = config.pathlock.service_name.as_deref().ok_or_else(|| {
                Error::config("pathlock.service_name is required for SQLite PathLock")
            })?;
            let path = path.to_string();
            let namespace = namespace.to_string();
            let provider = tokio::task::spawn_blocking(move || {
                let database = std::path::Path::new(&path);
                if !database.is_absolute() || namespace.trim().is_empty() {
                    return Err(crate::lock::types::PathLockError::InvalidRequest(
                        "SQLite PathLock requires an absolute sqlite_path and nonempty service_name"
                            .to_string(),
                    ));
                }
                if let Some(parent) = database.parent() {
                    std::fs::create_dir_all(parent).map_err(|error| {
                        crate::lock::types::PathLockError::Io(format!(
                            "failed to create SQLite PathLock parent directory: {error}"
                        ))
                    })?;
                }
                SQLitePathLockProvider::new(&path, &namespace)
            })
            .await
            .map_err(|error| Error::config(format!("SQLite PathLock worker failed: {error}")))?
            .map_err(|error| {
                Error::config(format!("SQLite PathLock initialization failed: {error}"))
            })?;
            Arc::new(provider)
        }
        #[cfg(feature = "cache")]
        "cache" => {
            let runtime = require_runtime(&runtimes, &config.pathlock.instance, "PathLock")?;
            let service_name = config.pathlock.service_name.as_deref().ok_or_else(|| {
                Error::config("pathlock service_name is required for cache-backed PathLock".to_string())
            })?;
            Arc::new(
                RedisPathLockProvider::new(runtime, service_name, config.pathlock.lock_expire_secs)
                    .map_err(|error| {
                        Error::config(format!("Redis PathLock initialization failed: {error}"))
                    })?,
            )
        }
        #[cfg(not(feature = "cache"))]
        "cache" => {
            return Err(Error::config(
                "cache-backed PathLock requires the ragfs cache feature".to_string(),
            ));
        }
        other => {
            return Err(Error::config(format!(
                "unsupported PathLock provider: {other}"
            )));
        }
    };
    let pathlock_manager = Arc::new(PathLockManager::new(
        mountable.clone() as Arc<dyn FileSystem>,
        provider,
        config.pathlock.clone(),
    ));
    // Inject into MountableFS so EncryptionWrappedFS can use it for dual-path exact lock.
    mountable
        .set_pathlock_manager(pathlock_manager.clone())
        .await;
    let inner: Arc<dyn FileSystem> = Arc::new(PathLockWrappedFS::new(
        pathlock_manager.clone(),
        mountable.clone() as Arc<dyn FileSystem>,
    ));

    let top: Arc<dyn FileSystem> = Arc::new(StatsWrappedFS::with_arc(inner));
    Ok(RagfsStack {
        mountable,
        top,
        pathlock_manager,
        #[cfg(feature = "cache")]
        cache_runtimes: runtimes,
    })
}

/// The single built-in plugin registration sequence (eliminates drift across call sites).
pub async fn register_builtin_plugins(fs: &MountableFS) {
    #[cfg(feature = "cache")]
    return register_builtin_plugins_with_runtimes(fs, HashMap::new()).await;

    #[cfg(not(feature = "cache"))]
    register_builtin_plugins_without_runtime(fs).await;
}

#[cfg(feature = "cache")]
async fn register_builtin_plugins_with_runtimes(
    fs: &MountableFS,
    runtimes: HashMap<String, Arc<CacheRuntime>>,
) {
    fs.register_plugin(crate::plugins::grep_snapshot::GrepSnapshotPlugin).await;
    fs.register_plugin(MemFSPlugin).await;
    fs.register_plugin(KVFSPlugin).await;
    fs.register_plugin(QueueFSPlugin::with_cache_runtimes(runtimes))
        .await;
    fs.register_plugin(SQLFSPlugin::new()).await;
    fs.register_plugin(LocalFSPlugin::new()).await;
    fs.register_plugin(ServerInfoFSPlugin::new()).await;
    #[cfg(feature = "s3")]
    fs.register_plugin(S3FSPlugin::new()).await;
}

#[cfg(not(feature = "cache"))]
async fn register_builtin_plugins_without_runtime(fs: &MountableFS) {
    fs.register_plugin(crate::plugins::grep_snapshot::GrepSnapshotPlugin).await;
    fs.register_plugin(MemFSPlugin).await;
    fs.register_plugin(KVFSPlugin).await;
    fs.register_plugin(QueueFSPlugin::new()).await;
    fs.register_plugin(SQLFSPlugin::new()).await;
    fs.register_plugin(LocalFSPlugin::new()).await;
    fs.register_plugin(ServerInfoFSPlugin::new()).await;
    #[cfg(feature = "s3")]
    fs.register_plugin(S3FSPlugin::new()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::context::{FsContextInner, PathLockContext, FS_CTX};
    use crate::core::{ConfigValue, PluginConfig, Result, WriteFlag};
    use crate::crypto;
    use std::collections::HashMap;
    use std::fs;
    use tempfile::TempDir;

    fn enc_config() -> RagfsConfig {
        RagfsConfig {
            encryption: Some(EncryptionConfig {
                root_key: [4u8; 32],
                provider_type: crypto::PROVIDER_LOCAL,
            }),
            ..RagfsConfig::default()
        }
    }

    fn enc_pathlock_config() -> RagfsConfig {
        RagfsConfig {
            encryption: Some(EncryptionConfig {
                root_key: [4u8; 32],
                provider_type: crypto::PROVIDER_LOCAL,
            }),
            pathlock: PathLockConfig {
                provider: "filesystem".to_string(),
                instance: "default".to_string(),
                service_name: None,
                sqlite_path: None,
                postgres_dsn_env: None,
                lock_timeout_secs: 0.0,
                lock_expire_secs: 30.0,
            },
        }
    }

    /// Create a plugin config for stack builder tests.
    fn plugin_config(
        name: &str,
        mount_path: &str,
        params: HashMap<String, ConfigValue>,
    ) -> PluginConfig {
        PluginConfig::single_backend(name, mount_path, params)
    }

    async fn mount_mem(stack: &RagfsStack) {
        stack
            .mountable
            .mount(plugin_config("memfs", "/mem", HashMap::new()))
            .await
            .unwrap();
    }

    /// Mount a LocalFS backend backed by a temporary directory.
    async fn mount_local(stack: &RagfsStack, mount_path: &str, local_dir: &str) -> Result<()> {
        let mut params = HashMap::new();
        params.insert(
            "local_dir".to_string(),
            ConfigValue::String(local_dir.to_string()),
        );
        stack
            .mountable
            .mount(plugin_config("localfs", mount_path, params))
            .await
    }

    #[tokio::test]
    async fn encrypted_stack_encrypts_on_disk() {
        let stack = build_default_stack(enc_config()).await.unwrap();
        mount_mem(&stack).await;

        let ctx = Arc::new(FsContextInner::new("tenant"));
        let top = stack.top.clone();
        FS_CTX
            .scope(ctx, async {
                top.write("/mem/f", b"hello", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                assert_eq!(top.read("/mem/f", 0, 0).await.unwrap(), b"hello");
            })
            .await;

        // Read raw bytes from mountable (bypasses encryption layer) to verify ciphertext.
        let raw = stack.mountable.read_raw("/mem/f", 0, 0).await.unwrap();
        assert!(crypto::is_encrypted(&raw));
    }

    #[tokio::test]
    async fn encrypted_stack_with_pathlock_does_not_reacquire_final_lock() {
        let stack = build_default_stack(enc_pathlock_config()).await.unwrap();
        mount_mem(&stack).await;

        let write = FS_CTX.scope(Arc::new(FsContextInner::new("tenant")), async {
            stack
                .top
                .write("/mem/f", b"hello", 0, WriteFlag::Create)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_millis(200), write)
            .await
            .expect("encrypted write blocked on its own final-path lock")
            .unwrap();

        let rewrite = FS_CTX.scope(Arc::new(FsContextInner::new("tenant")), async {
            stack
                .top
                .write("/mem/f", b"updated", 0, WriteFlag::Create)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_millis(200), rewrite)
            .await
            .expect("encrypted rewrite blocked on an unreleased lock token")
            .unwrap();
    }

    #[tokio::test]
    async fn encrypted_write_extends_outer_lease() {
        let stack = build_default_stack(enc_pathlock_config()).await.unwrap();
        mount_mem(&stack).await;
        let manager = &stack.pathlock_manager;
        let outer = manager
            .acquire_exact("/mem/f", std::time::Duration::ZERO, None)
            .await
            .unwrap();
        let ctx = Arc::new(FsContextInner::with_pathlock(
            "tenant",
            PathLockContext {
                lease_ref: Some(outer.lease.lease_ref.clone()),
                disable_auto_pathlock: false,
            },
        ));

        let write = FS_CTX.scope(ctx, async {
            stack
                .top
                .write("/mem/f", b"hello", 0, WriteFlag::Create)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_millis(200), write)
            .await
            .expect("encrypted write blocked on its outer final-path lease")
            .unwrap();

        manager.release(&outer).await.unwrap();
    }

    #[tokio::test]
    async fn encrypted_write_rejects_uncovered_outer_lease() {
        let stack = build_default_stack(enc_pathlock_config()).await.unwrap();
        mount_mem(&stack).await;
        let manager = &stack.pathlock_manager;
        let outer = manager
            .acquire_exact("/mem/other", std::time::Duration::ZERO, None)
            .await
            .unwrap();
        let ctx = Arc::new(FsContextInner::with_pathlock(
            "tenant",
            PathLockContext {
                lease_ref: Some(outer.lease.lease_ref.clone()),
                disable_auto_pathlock: false,
            },
        ));

        let error = FS_CTX
            .scope(ctx, async {
                stack
                    .top
                    .write("/mem/f", b"hello", 0, WriteFlag::Create)
                    .await
            })
            .await
            .unwrap_err();

        assert!(error
            .to_string()
            .contains("does not cover the requested operation"));
        manager.release(&outer).await.unwrap();
    }

    #[tokio::test]
    async fn default_stack_initializes_pathlock_manager() {
        let stack = build_default_stack(RagfsConfig::default()).await.unwrap();
        let snapshot = stack.pathlock_manager.observe().await;
        assert_eq!(snapshot.active_locks, 0);
    }

    #[tokio::test]
    async fn plaintext_stack_has_no_encryption_layer() {
        let stack = build_default_stack(RagfsConfig::default()).await.unwrap();
        mount_mem(&stack).await;

        // No FS_CTX scope needed; bytes are stored verbatim.
        stack
            .top
            .write("/mem/f", b"hello", 0, WriteFlag::Create)
            .await
            .unwrap();
        let raw = stack.mountable.read_raw("/mem/f", 0, 0).await.unwrap();
        assert_eq!(raw, b"hello", "plaintext stack stores raw bytes");
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn configured_stack_does_not_create_runtime_when_cache_is_unused() {
        let stack = build_configured_stack(RagfsConfig::default(), None)
            .await
            .unwrap();

        assert!(stack.cache_runtimes.is_empty());
    }

    #[tokio::test]
    async fn default_stack_builds_sqlite_pathlock_without_cache() {
        let dir = tempfile::tempdir().unwrap();
        let config = RagfsConfig {
            pathlock: PathLockConfig {
                provider: "sqlite".into(),
                service_name: Some("builder-test".into()),
                sqlite_path: Some(dir.path().join("locks.db").to_str().unwrap().into()),
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };
        let stack = build_default_stack(config).await.unwrap();
        let lease = stack
            .pathlock_manager
            .acquire_tree("/missing", std::time::Duration::ZERO, None)
            .await
            .unwrap();
        assert_eq!(lease.lease.lock_paths, vec!["/missing"]);
        stack.pathlock_manager.release(&lease).await.unwrap();
    }

    #[tokio::test]
    async fn default_stack_rejects_sqlite_pathlock_without_shared_database() {
        let config = RagfsConfig {
            pathlock: PathLockConfig {
                provider: "sqlite".into(),
                service_name: Some("builder-test".into()),
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };
        let error = match build_default_stack(config).await {
            Ok(_) => panic!("SQLite PathLock unexpectedly built without database"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("sqlite_path"));
    }

    #[tokio::test]
    async fn default_stack_rejects_unknown_pathlock_provider() {
        let config = RagfsConfig {
            pathlock: PathLockConfig {
                provider: "unknown".to_string(),
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };

        let error = match build_default_stack(config).await {
            Ok(_) => panic!("unknown PathLock provider unexpectedly built"),
            Err(error) => error,
        };

        assert!(error.to_string().contains("unknown"));
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn configured_stack_rejects_redis_pathlock_without_runtime() {
        let config = RagfsConfig {
            pathlock: PathLockConfig {
                provider: "cache".to_string(),
                service_name: Some("builder-test".to_string()),
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };

        let error = match build_configured_stack(config, None).await {
            Ok(_) => panic!("Redis PathLock unexpectedly built without Runtime"),
            Err(error) => error,
        };

        assert!(error.to_string().contains("PathLock"));
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn configured_stack_builds_redis_pathlock_with_shared_runtime() {
        let Ok(endpoint) = std::env::var("REDIS_URL") else {
            return;
        };
        let service_name = format!("builder-pathlock-test-{}", std::process::id());
        let config = RagfsConfig {
            pathlock: PathLockConfig {
                provider: "cache".to_string(),
                service_name: Some(service_name),
                lock_expire_secs: 3.0,
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };
        let stack = build_configured_stack(
            config,
            Some(CacheStackConfig {
                instances: HashMap::from([(
                    "default".to_string(),
                    CacheRuntimeProviderConfig::Redis(RedisProviderConfig {
                        endpoints: vec![endpoint],
                        command_timeout_ms: 1_000,
                        ..RedisProviderConfig::default()
                    }),
                )]),
                cachefs: CacheFsConfig::default(),
            }),
        )
        .await
        .unwrap();

        let lease = stack
            .pathlock_manager
            .acquire_exact(
                "/local/account-a/builder",
                std::time::Duration::ZERO,
                None,
            )
            .await
            .unwrap();

        assert!(stack.cache_runtimes.contains_key("default"));
        assert_eq!(lease.lease.lock_paths, vec!["/local/account-a/builder"]);
        stack.pathlock_manager.release(&lease).await.unwrap();
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn configured_stack_rejects_cachefs_without_global_provider() {
        let result = build_configured_stack(
            RagfsConfig::default(),
            Some(CacheStackConfig {
                instances: HashMap::new(),
                cachefs: CacheFsConfig {
                    enabled: true,
                    ..CacheFsConfig::default()
                },
            }),
        )
        .await;
        let error = match result {
            Ok(_) => panic!("CacheFS unexpectedly started without a provider"),
            Err(error) => error,
        };

        assert!(error.to_string().contains("CacheFS"));
    }

    #[cfg(feature = "cache")]
    #[tokio::test]
    async fn configured_runtime_can_power_queuefs_without_enabling_cachefs() {
        let Ok(endpoint) = std::env::var("QUEUEFS_REDIS_TEST_URL") else {
            return;
        };
        let stack = build_configured_stack(
            RagfsConfig::default(),
            Some(CacheStackConfig {
                instances: HashMap::from([(
                    "default".to_string(),
                    CacheRuntimeProviderConfig::Redis(RedisProviderConfig {
                        endpoints: vec![endpoint],
                        command_timeout_ms: 1_000,
                        ..RedisProviderConfig::default()
                    }),
                )]),
                cachefs: CacheFsConfig::default(),
            }),
        )
        .await
        .unwrap();
        let mut params = HashMap::new();
        params.insert("backend".into(), ConfigValue::String("cache".into()));
        params.insert(
            "service_name".into(),
            ConfigValue::String(format!("builder-test-{}", uuid::Uuid::new_v4())),
        );

        stack
            .mountable
            .mount(plugin_config("queuefs", "/queue", params))
            .await
            .unwrap();
        stack.top.mkdir("/queue/jobs", 0o755).await.unwrap();
        stack
            .top
            .write("/queue/jobs/enqueue", b"job", 0, WriteFlag::None)
            .await
            .unwrap();
        assert_eq!(
            stack.top.read("/queue/jobs/size", 0, 0).await.unwrap(),
            b"1"
        );
    }

    #[tokio::test]
    async fn encrypted_stack_preserves_queuefs_control_semantics() {
        let stack = build_default_stack(enc_config()).await.unwrap();
        stack
            .mountable
            .mount(plugin_config("queuefs", "/queue", HashMap::new()))
            .await
            .unwrap();

        let ctx = Arc::new(FsContextInner::new("_system"));
        let top = stack.top.clone();
        FS_CTX
            .scope(ctx, async {
                top.mkdir("/queue/semantic", 0o755).await.unwrap();
                top.write("/queue/semantic/enqueue", b"payload", 0, WriteFlag::None)
                    .await
                    .unwrap();

                let size = top.read("/queue/semantic/size", 0, 0).await.unwrap();
                assert_eq!(String::from_utf8(size).unwrap(), "1");

                let msg = top.read("/queue/semantic/dequeue", 0, 0).await.unwrap();
                assert!(!crypto::is_encrypted(&msg));
            })
            .await;
    }

    #[tokio::test]
    async fn encrypted_mount_writes_backend_shape_guard() {
        let dir = TempDir::new().unwrap();
        let stack = build_default_stack(enc_config()).await.unwrap();

        mount_local(&stack, "/local", dir.path().to_str().unwrap())
            .await
            .unwrap();

        let manifest = fs::read(dir.path().join("backend_meta.json")).unwrap();
        assert!(crypto::is_encrypted(&manifest));
        let account_key = crypto::hkdf_sha256(&[4u8; 32], b"_system");
        let (_provider, enc_key, key_iv, data_iv, ciphertext) =
            crypto::parse_envelope(&manifest).unwrap();
        let file_key =
            crypto::aes_gcm_decrypt(&account_key, key_iv.try_into().unwrap(), enc_key).unwrap();
        let file_key: [u8; 32] = file_key.as_slice().try_into().unwrap();
        let plaintext =
            crypto::aes_gcm_decrypt(&file_key, data_iv.try_into().unwrap(), ciphertext).unwrap();
        assert!(plaintext.is_empty());
    }

    #[tokio::test]
    async fn encrypted_mount_rejects_legacy_plaintext_backend_without_manifest() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("legacy.txt"), b"plaintext").unwrap();

        let stack = build_default_stack(enc_config()).await.unwrap();
        let err = mount_local(&stack, "/local", dir.path().to_str().unwrap())
            .await
            .unwrap_err();

        match err {
            crate::core::errors::Error::Config(message) => {
                assert!(message.contains("backend storage shape mismatch"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn encrypted_mount_ignores_legacy_plaintext_task_records() {
        let dir = TempDir::new().unwrap();
        let account_task_dir = dir.path().join("default/_system/tasks/default");
        let system_task_dir = dir.path().join("_system/tasks/root");
        fs::create_dir_all(&account_task_dir).unwrap();
        fs::create_dir_all(&system_task_dir).unwrap();
        fs::write(
            account_task_dir.join("00f676a8-b8cf-4b1a-a0a9-fe46ca3324d3.json"),
            br#"{"task_id":"account-task"}"#,
        )
        .unwrap();
        fs::write(
            system_task_dir.join("00f676a8-b8cf-4b1a-a0a9-fe46ca3324d4.json"),
            br#"{"task_id":"system-task"}"#,
        )
        .unwrap();

        let stack = build_default_stack(enc_config()).await.unwrap();
        mount_local(&stack, "/local", dir.path().to_str().unwrap())
            .await
            .unwrap();

        let manifest = fs::read(dir.path().join("backend_meta.json")).unwrap();
        assert!(crypto::is_encrypted(&manifest));
    }
}

#[cfg(all(test, feature = "cache"))]
#[path = "tests/test_multi_runtime_builder.rs"]
mod test_multi_runtime_builder;
