use super::super::envelope::QueryCacheEnvelope;
use super::*;
use crate::cache_runtime::{CacheRuntime, MemoryMockProvider, ScoredMember};
use crate::core::{FileInfo, FileSystem, WriteFlag};
use crate::plugins::memfs::MemFileSystem;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const SERVICE_NAME: &str = "query-cache-test";

#[tokio::test]
async fn stat_bypass_observes_backend_updates_without_using_query_cache() {
    use crate::core::context::{FsContextInner, FS_CTX};
    use crate::plugins::localfs::LocalFileSystem;
    use std::time::UNIX_EPOCH;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("file.txt");
    std::fs::write(&path, b"old").unwrap();
    let old_time = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
    std::fs::File::open(&path)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    let backend = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
    let cached =
        CachedFileSystem::with_runtime(Box::new(backend), CacheRuntime::memory(), SERVICE_NAME);
    let old = cached.stat("/file.txt").await.unwrap();
    assert_eq!(old.timestamp_version, 1_700_000_000_123);
    // A cache round trip must not truncate the millisecond part.
    assert_eq!(
        cached.stat("/file.txt").await.unwrap().timestamp_version,
        old.timestamp_version
    );

    std::fs::write(&path, b"new content").unwrap();
    let new_time = old_time + Duration::from_millis(1);
    std::fs::File::open(&path)
        .unwrap()
        .set_modified(new_time)
        .unwrap();
    assert_eq!(cached.stat("/file.txt").await.unwrap().size, 3);
    let fresh = FS_CTX
        .scope(
            Arc::new(FsContextInner::new("account").with_bypass_cache(true)),
            cached.stat("/file.txt"),
        )
        .await
        .unwrap();
    assert_eq!(fresh.size, 11);
    assert_eq!(fresh.timestamp_version, 1_700_000_000_124);
    // A bypass is read-only: it does not refresh the ordinary query cache.
    let still_cached = cached.stat("/file.txt").await.unwrap();
    assert_eq!(still_cached.size, 3);
    assert_eq!(still_cached.timestamp_version, old.timestamp_version);
}

#[tokio::test]
async fn legacy_stat_cache_without_timestamp_version_refills_from_backend() {
    use crate::plugins::localfs::LocalFileSystem;
    use std::time::UNIX_EPOCH;

    #[derive(serde::Deserialize)]
    struct LegacyFileInfo {
        name: String,
        size: u64,
        mode: u32,
        mod_time: u64,
        is_dir: bool,
    }

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("file.txt");
    std::fs::write(&path, b"backend body").unwrap();
    let modified = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
    std::fs::File::open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let backend = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
    let runtime = CacheRuntime::memory();
    let cached =
        CachedFileSystem::with_runtime(Box::new(backend), Arc::clone(&runtime), SERVICE_NAME);
    let (request, query_hash) = canonical_query_request(json!({"path": "/file.txt"})).unwrap();
    let bucket_key = query_bucket_key(SERVICE_NAME, "/file.txt", "stat");
    let legacy = Bytes::from(
        serde_json::to_vec(&json!({
            "request": request,
            "payload": {
                "name": "file.txt",
                "size": 5,
                "mode": 0o644,
                "mod_time": 1_700_000_000_u64,
                "is_dir": false,
            },
        }))
        .unwrap(),
    );
    assert!(QueryCacheEnvelope::<FileInfo>::decode(&legacy).is_err());

    // An old instance can refill the same shared bucket during rolling upgrades.
    for expected_fallbacks in 1..=2 {
        let (epoch, _) = cached
            .begin_query_fill(&bucket_key, &query_hash, cached.query_ttl_ms())
            .await
            .unwrap();
        assert!(
            cached
                .cache_hash_put(
                    &bucket_key,
                    epoch,
                    &query_hash,
                    legacy.clone(),
                    cached.query_ttl_ms(),
                )
                .await
        );
        let fresh = cached.stat("/file.txt").await.unwrap();
        assert_eq!(fresh.size, 12);
        assert_eq!(fresh.timestamp_version, 1_700_000_000_123);
        assert_eq!(
            cached.metrics().snapshot().backend_fallbacks,
            expected_fallbacks
        );

        let refilled = runtime
            .hget(&bucket_key, &query_hash)
            .await
            .unwrap()
            .unwrap();
        let modern = QueryCacheEnvelope::<FileInfo>::decode(&refilled)
            .unwrap()
            .into_payload();
        assert_eq!(modern.timestamp_version, fresh.timestamp_version);
        // Old readers ignore the additional field in a modern cached payload.
        let old_reader = QueryCacheEnvelope::<LegacyFileInfo>::decode(&refilled)
            .unwrap()
            .into_payload();
        assert_eq!(old_reader.name, "file.txt");
        assert_eq!(old_reader.size, fresh.size);
        assert_eq!(old_reader.mode, 0o644);
        assert_eq!(old_reader.mod_time, 1_700_000_000);
        assert!(!old_reader.is_dir);
    }
    assert!(cached.metrics().snapshot().errors > 0);
}

/// An external write must be visible to an uncached stat, without caching its result.
#[tokio::test]
async fn stat_refresh_and_bypass_skip_stale_query_cache() {
    use crate::core::context::{FsContextInner, FS_CTX};
    use crate::plugins::localfs::LocalFileSystem;

    for refresh in [false, true] {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("file");
        std::fs::write(&path, b"old").unwrap();
        let backend = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        let runtime = CacheRuntime::memory_with_provider(Arc::new(MemoryMockProvider::new()));
        let cached = CachedFileSystem::with_runtime(Box::new(backend), runtime, SERVICE_NAME);
        assert_eq!(cached.stat("/file").await.unwrap().size, 3);
        std::fs::write(&path, b"new content").unwrap();
        assert_eq!(cached.stat("/file").await.unwrap().size, 3);
        let context = if refresh {
            FsContextInner::new("tenant").with_refresh(true)
        } else {
            FsContextInner::new("tenant").with_bypass_cache(true)
        };
        FS_CTX
            .scope(Arc::new(context), async {
                assert_eq!(cached.stat("/file").await.unwrap().size, 11);
                std::fs::remove_file(&path).unwrap();
                assert!(matches!(
                    cached.stat("/file").await,
                    Err(crate::core::Error::NotFound(_))
                ));
            })
            .await;
        // Bypassed responses neither read nor populate the query cache.
        assert_eq!(cached.stat("/file").await.unwrap().size, 3);
        let metrics = cached.metrics().snapshot();
        assert_eq!(metrics.query_misses, 1);
        assert_eq!(metrics.query_hits, 2);
        assert_eq!(metrics.puts, 1);
    }
}

/// Return a sorted list of entry names for stable assertions.
fn sorted_names(entries: Vec<FileInfo>) -> Vec<String> {
    let mut names = entries
        .into_iter()
        .map(|entry| entry.name)
        .collect::<Vec<_>>();
    names.sort();
    names
}

/// Wait until asynchronous invalidation reaches the expected unlink count.
async fn wait_for_unlink_count(provider: &MemoryMockProvider, expected: u64) {
    for _ in 0..50 {
        if provider.unlink_count() >= expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!(
        "expected at least {expected} unlink calls, got {}",
        provider.unlink_count()
    );
}

/// Wait until one delayed cache fill reaches the provider.
async fn wait_for_set_start(provider: &MemoryMockProvider) {
    for _ in 0..50 {
        if provider.max_concurrent_sets() > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("expected a cache fill to reach the provider");
}

/// Wait until one query index member disappears.
async fn wait_for_index_member_removed(
    runtime: &Arc<CacheRuntime>,
    index_key: &str,
    member: &str,
) {
    for _ in 0..50 {
        if runtime
            .zscan_match(index_key, member, 100)
            .await
            .unwrap()
            .is_empty()
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("expected query index member {member} to be removed");
}

/// Verifies read_dir hits the query cache and write invalidates the parent bucket.
#[tokio::test]
async fn query_cache_hits_and_invalidates_after_write() {
    let backend = MemFileSystem::new();
    backend.mkdir("/docs", 0o755).await.unwrap();
    backend
        .write("/docs/a.txt", b"a", 0, WriteFlag::Create)
        .await
        .unwrap();
    let provider = Arc::new(MemoryMockProvider::new());
    let runtime = CacheRuntime::memory_with_provider(Arc::clone(&provider));
    let cached = CachedFileSystem::with_runtime(Box::new(backend), runtime, SERVICE_NAME);

    assert_eq!(
        sorted_names(cached.read_dir("/docs", None, None, None, None).await.unwrap()),
        vec!["a.txt"]
    );
    assert_eq!(
        sorted_names(cached.read_dir("/docs", None, None, None, None).await.unwrap()),
        vec!["a.txt"]
    );
    let snapshot = cached.metrics().snapshot();
    assert_eq!(snapshot.query_misses, 1);
    assert_eq!(snapshot.query_hits, 1);
    assert_eq!(snapshot.backend_fallbacks, 1);
    assert_eq!(snapshot.puts, 1);

    let expected_unlinks = provider.unlink_count() + 1;
    cached
        .write("/docs/b.txt", b"b", 0, WriteFlag::Create)
        .await
        .unwrap();
    wait_for_unlink_count(&provider, expected_unlinks).await;

    assert_eq!(
        sorted_names(cached.read_dir("/docs", None, None, None, None).await.unwrap()),
        vec!["a.txt", "b.txt"]
    );
    assert_eq!(cached.metrics().snapshot().query_misses, 2);
}

/// Verifies invalidation prevents an older backend result from restoring stale cache data.
#[tokio::test]
async fn invalidation_rejects_an_older_query_fill() {
    let backend = MemFileSystem::new();
    backend.mkdir("/docs", 0o755).await.unwrap();
    backend
        .write("/docs/a.txt", b"a", 0, WriteFlag::Create)
        .await
        .unwrap();
    let provider = Arc::new(MemoryMockProvider::new().with_set_delay(Duration::from_millis(200)));
    let runtime = CacheRuntime::memory_with_provider(Arc::clone(&provider));
    let cached = Arc::new(CachedFileSystem::with_runtime(
        Box::new(backend),
        runtime,
        SERVICE_NAME,
    ));

    let stale_reader = {
        let cached = Arc::clone(&cached);
        tokio::spawn(async move { cached.read_dir("/docs", None, None, None, None).await })
    };
    wait_for_set_start(&provider).await;

    let mut buckets = Vec::new();
    cached.collect_path_change_buckets("/docs/b.txt", &mut buckets);
    buckets.sort();
    buckets.dedup();
    let expected_unlinks = provider.unlink_count() + buckets.len() as u64;
    cached
        .write("/docs/b.txt", b"b", 0, WriteFlag::Create)
        .await
        .unwrap();
    wait_for_unlink_count(&provider, expected_unlinks).await;

    assert_eq!(
        sorted_names(stale_reader.await.unwrap().unwrap()),
        vec!["a.txt"]
    );
    assert_eq!(
        sorted_names(
            cached
                .read_dir("/docs", None, None, None, None)
                .await
                .unwrap()
        ),
        vec!["a.txt", "b.txt"]
    );
}

/// Verifies PathLock sidecar files are filtered before query results are cached.
#[tokio::test]
async fn pathlock_files_are_not_stored_in_query_cache() {
    let backend = MemFileSystem::new();
    backend.mkdir("/docs", 0o755).await.unwrap();
    backend
        .write("/docs/visible.txt", b"visible", 0, WriteFlag::Create)
        .await
        .unwrap();
    backend
        .write("/docs/.path.ovlock", b"lock", 0, WriteFlag::Create)
        .await
        .unwrap();
    backend
        .write(
            "/docs/.exact.ovlock.visible.txt.1234",
            b"lock",
            0,
            WriteFlag::Create,
        )
        .await
        .unwrap();
    let runtime = CacheRuntime::memory_with_provider(Arc::new(MemoryMockProvider::new()));
    let cached =
        CachedFileSystem::with_runtime(Box::new(backend), Arc::clone(&runtime), SERVICE_NAME);

    assert_eq!(
        sorted_names(
            cached
                .read_dir("/docs", None, None, None, None)
                .await
                .unwrap()
        ),
        vec!["visible.txt"]
    );
    assert_eq!(
        sorted_names(cached.read_internal_dir("/docs").await.unwrap()),
        vec![
            ".exact.ovlock.visible.txt.1234",
            ".path.ovlock",
            "visible.txt",
        ]
    );

    let (request, query_hash) = canonical_query_request(json!({
        "path": "/docs",
        "offset": null,
        "limit": null,
        "sort_by": null,
        "sort_order": null,
    }))
    .unwrap();
    let bucket_key = query_bucket_key(SERVICE_NAME, "/docs", "read_dir");
    let cached_value = runtime
        .hget(&bucket_key, &query_hash)
        .await
        .unwrap()
        .expect("read_dir result should be cached");
    let envelope = QueryCacheEnvelope::<Vec<FileInfo>>::decode(&cached_value).unwrap();
    assert!(envelope.request_matches(&request));
    assert_eq!(sorted_names(envelope.into_payload()), vec!["visible.txt"]);

    cached.stat("/docs/.path.ovlock").await.unwrap();
    let (_, internal_hash) = canonical_query_request(json!({
        "path": "/docs/.path.ovlock",
    }))
    .unwrap();
    let internal_bucket = query_bucket_key(SERVICE_NAME, "/docs/.path.ovlock", "stat");
    assert_eq!(
        runtime
            .hget(&internal_bucket, &internal_hash)
            .await
            .unwrap(),
        None
    );
}

/// Verifies repeated changes trigger bounded cleanup for expired query index members.
#[tokio::test]
async fn query_index_gc_removes_expired_members_after_change_threshold() {
    let backend = MemFileSystem::new();
    backend.mkdir("/docs", 0o755).await.unwrap();
    let runtime = CacheRuntime::memory_with_provider(Arc::new(MemoryMockProvider::new()));
    let cached =
        CachedFileSystem::with_runtime(Box::new(backend), Arc::clone(&runtime), SERVICE_NAME);
    let index_key = cached.query_index_key();
    let expired_bucket = query_bucket_key(SERVICE_NAME, "/expired", "read_dir");
    let fresh_bucket = query_bucket_key(SERVICE_NAME, "/fresh", "read_dir");

    runtime
        .zadd(
            &index_key,
            vec![ScoredMember {
                member: expired_bucket.clone(),
                score: 0.0,
            }],
        )
        .await
        .unwrap();
    runtime
        .zadd(
            &index_key,
            vec![ScoredMember {
                member: fresh_bucket.clone(),
                score: u64::MAX as f64,
            }],
        )
        .await
        .unwrap();

    for index in 0..QUERY_INDEX_GC_TRIGGER_THRESHOLD {
        cached
            .write(&format!("/docs/{index}.txt"), b"x", 0, WriteFlag::Create)
            .await
            .unwrap();
    }

    wait_for_index_member_removed(&runtime, &index_key, &expired_bucket).await;
    assert_eq!(
        runtime
            .zscan_match(&index_key, &fresh_bucket, 100)
            .await
            .unwrap(),
        vec![fresh_bucket]
    );
}

#[tokio::test]
async fn query_bucket_expiration_uses_override_or_provider_default() {
    for (override_seconds, expected_seconds) in [(Some(60), 60), (None, 300)] {
        let backend = MemFileSystem::new();
        backend.mkdir("/docs", 0o755).await.unwrap();
        backend
            .write("/docs/a.txt", b"a", 0, WriteFlag::Create)
            .await
            .unwrap();
        let provider = Arc::new(MemoryMockProvider::new());
        let runtime = CacheRuntime::memory_with_provider(Arc::clone(&provider));
        let cached = CachedFileSystem::with_runtime(Box::new(backend), runtime, SERVICE_NAME)
            .with_shared_redis_ttl(override_seconds.map(Duration::from_secs));

        cached
            .read_dir("/docs", None, None, None, None)
            .await
            .unwrap();

        let bucket_key = query_bucket_key(SERVICE_NAME, "/docs", "read_dir");
        let remaining = provider
            .expiration_remaining(&bucket_key)
            .await
            .expect("the read_dir bucket should carry an expiration");
        assert!(
            (Duration::from_secs(expected_seconds - 5)..=Duration::from_secs(expected_seconds))
                .contains(&remaining),
            "expected TTL near {expected_seconds}s with override {override_seconds:?}, got {remaining:?}"
        );
    }
}
