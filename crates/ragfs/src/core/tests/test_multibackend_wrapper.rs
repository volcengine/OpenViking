use super::*;
use crate::lock::{MemoryPathLockProvider, PathLockConfig, PathLockManager};
use crate::multibackend::provider::FilesystemProvider;
use crate::plugins::memfs::MemFileSystem;

/// Verifies startup skips one account whose V2 partition directory is missing.
#[tokio::test]
async fn build_skips_account_with_missing_partition_directory() {
    let primary: Arc<dyn FileSystem> = Arc::new(MemFileSystem::new());
    let manager = Arc::new(PathLockManager::new(
        primary.clone(),
        Arc::new(MemoryPathLockProvider::new()),
        PathLockConfig::default(),
    ));
    let store = Arc::new(MetadataStore::new(primary.clone(), manager, "/local").unwrap());
    store.initialize_account("account", 16, &[]).await.unwrap();
    let partitions_dir = store.paths().account_partitions("account").unwrap().0;
    store.remove_all(&format!("{partitions_dir}/0")).await.unwrap();
    let provider = Arc::new(FilesystemProvider::new(store.clone()));

    let result = MultiWriteWrappedFS::builder(primary)
        .with_metadata_store(store)
        .with_metadata_provider(provider)
        .initial_partitions(16)
        .build_inactive()
        .await;

    assert!(result.is_ok(), "build failed: {:?}", result.err());
}

#[tokio::test]
async fn versioned_mutations_publish_events_only_on_primary_success() {
    use crate::core::AtomicWriteCondition::*;

    let primary: Arc<dyn FileSystem> = Arc::new(MemFileSystem::new());
    let manager = Arc::new(PathLockManager::new(
        primary.clone(),
        Arc::new(MemoryPathLockProvider::new()),
        PathLockConfig::default(),
    ));
    let store = Arc::new(MetadataStore::new(primary.clone(), manager, "/local").unwrap());
    let provider = Arc::new(FilesystemProvider::new(store.clone()));
    let fs = MultiWriteWrappedFS::builder(primary.clone())
        .ctx_resolver(Arc::new(
            crate::multibackend::meta::RelativePathFsContextResolver,
        ))
        .with_metadata_store(store)
        .with_metadata_provider(provider)
        .initial_partitions(16)
        .build_inactive()
        .await
        .unwrap();
    let path = "/account/task.json";
    primary.ensure_parent_dirs(path, 0o755).await.unwrap();

    assert!(fs.write_atomic(path, b"original", Absent).await.unwrap());
    let (data, original) = fs.read_versioned(path).await.unwrap();
    assert_eq!(data, b"original");
    assert!(fs
        .write_atomic(path, b"replacement", Matches(&original))
        .await
        .unwrap());
    assert_eq!(primary.read(path, 0, 0).await.unwrap(), b"replacement");
    assert!(!fs
        .write_atomic(path, b"stale write", Matches(&original))
        .await
        .unwrap());
    assert!(!fs.remove_versioned(path, &original).await.unwrap());
    assert_eq!(fs.inner.runtime.pending_event_count(), 2);

    let (_, current) = fs.read_versioned(path).await.unwrap();
    assert!(fs.remove_versioned(path, &current).await.unwrap());
    assert_eq!(fs.inner.runtime.pending_event_count(), 3);
}
