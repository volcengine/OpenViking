//! S3FS - S3-backed File System
//!
//! A file system backed by Amazon S3 or S3-compatible object storage.
//! Supports AWS S3, MinIO, LocalStack, ByteDance TOS, and other
//! S3-compatible services.
//!
//! ## Features
//!
//! - Full POSIX-like file system operations over S3
//! - Directory simulation via prefix/delimiter listing + marker objects
//! - Dual-layer caching (directory listings + stat metadata)
//! - Range-based reads for partial file access
//! - Configurable directory marker modes
//! - Support for custom S3 endpoints

pub mod cache;
pub mod client;
mod tree;

use async_trait::async_trait;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use cache::{S3ListDirCache, S3StatCache};
use client::{ListTreePage, S3Client};
use futures::stream::{self, StreamExt};
use grep_matcher::Matcher;
use grep_regex::RegexMatcher;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::core::context::FsContextView;
use crate::core::filesystem::{
    grep_file_content, grep_file_content_with_read, relative_depth, relative_match_file,
    sort_directory_entries,
};
use crate::core::glob::PreparedGlob;
use crate::core::grep::{
    candidate_matcher, default_grep_concurrency, is_candidate_scan, read_or_skip, GrepLineCollector,
    GrepThreadReservation,
};
use crate::core::types::GrepContextLine;
use crate::core::{
    ConfigParameter, Error, FileInfo, FileSystem, GlobEntry, GlobPage, GrepMatch, GrepOptions,
    GrepResult, PluginConfig, Result, ServicePlugin, TreeEntry, WriteFlag,
};
use tree::{build_tree_entries_from_flat_listing, build_tree_entries_from_listing_page, rel_parts};

/// Check whether `path` is under `exclude_path` (including itself).
fn s3_is_excluded_path(path: &str, exclude_path: &str) -> bool {
    if exclude_path == "/" {
        return true;
    }

    path == exclude_path
        || path
            .strip_prefix(exclude_path)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

async fn finalize_remove_all(
    dir_cache: &S3ListDirCache,
    stat_cache: &S3StatCache,
    path: &str,
    result: Result<()>,
) -> Result<()> {
    if path == "/" {
        dir_cache.invalidate_prefix("/").await;
        stat_cache.invalidate_prefix("/").await;
    } else {
        dir_cache.invalidate_parent(path).await;
        dir_cache.invalidate_prefix(path).await;
        stat_cache.invalidate_prefix(path).await;
    }

    result
}

/// Abstract trait for reading chunks from a file during grep.
/// Extracted to allow unit testing chunk-boundary logic with mock providers.
#[async_trait]
trait ChunkReader: Send {
    async fn read_chunk(&mut self, offset: u64, size: u64) -> Result<Vec<u8>>;
}

/// S3-backed chunk reader — delegates to `get_object_range`.
struct S3ChunkReader<'a> {
    client: &'a S3Client,
    key: &'a str,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct S3GlobToken {
    scope: String,
    scan_token: Option<String>,
    page_entries: Vec<GlobEntry>,
    page_offset: usize,
    last_rel_parts: Vec<String>,
}

#[async_trait]
impl ChunkReader for S3ChunkReader<'_> {
    async fn read_chunk(&mut self, offset: u64, size: u64) -> Result<Vec<u8>> {
        self.client.get_object_range(self.key, offset, size).await
    }
}

/// Core streaming grep logic: reads chunks via a [`ChunkReader`],
/// handles line-boundary stitching across chunk edges, and returns
/// matches up to `remaining_limit`.
async fn grep_stream(
    rel_file: &str,
    file_size: u64,
    re: &RegexMatcher,
    remaining_limit: usize,
    before_context: usize,
    after_context: usize,
    chunk_size: u64,
    max_partial_size: usize,
    reader: &mut dyn ChunkReader,
) -> Result<Vec<GrepMatch>> {
    if remaining_limit == 0 {
        return Ok(Vec::new());
    }

    let mut offset: u64 = 0;
    let mut partial = Vec::new();
    let mut line_no: u64 = 0;
    let mut result = GrepResult {
        matches: Vec::with_capacity(remaining_limit.min(64)),
        count: 0,
    };
    let mut collector = GrepLineCollector::new(
        rel_file.to_string(),
        file_size,
        before_context,
        after_context,
        remaining_limit,
        &mut result,
    );

    while offset < file_size {
        let chunk = reader.read_chunk(offset, chunk_size).await?;
        let is_last = chunk.is_empty()
            || chunk.len() < chunk_size as usize
            || offset + chunk.len() as u64 >= file_size;
        offset += chunk.len() as u64;
        partial.extend_from_slice(&chunk);

        if is_last && !partial.is_empty() && !partial.ends_with(b"\n") {
            partial.push(b'\n');
        }

        if let Some(complete_end) = partial
            .iter()
            .rposition(|&byte| byte == b'\n')
            .map(|p| p + 1)
        {
            let remainder = partial.split_off(complete_end);
            let complete = std::mem::replace(&mut partial, remainder);
            for line_bytes in complete[..complete.len() - 1].split(|&byte| byte == b'\n') {
                line_no += 1;
                let content = String::from_utf8_lossy(line_bytes)
                    .trim_end_matches('\r')
                    .to_string();
                let is_match = re.is_match(content.as_bytes()).unwrap_or(false);
                if !collector.consume_line(
                    rel_file,
                    GrepContextLine {
                        line: line_no,
                        content,
                    },
                    is_match,
                ) {
                    drop(collector);
                    return Ok(result.matches);
                }
            }
        }

        if partial.len() > max_partial_size {
            drop(collector);
            return Ok(result.matches);
        }
        if is_last {
            break;
        }
    }

    drop(collector);
    Ok(result.matches)
}

/// S3-backed file system
pub struct S3FileSystem {
    client: Arc<S3Client>,
    dir_cache: S3ListDirCache,
    stat_cache: S3StatCache,
}

impl S3FileSystem {
    /// Create a new S3FileSystem
    pub async fn new(config: &PluginConfig) -> Result<Self> {
        let client = S3Client::new(&config.params).await?;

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
            .get("cache_ttl")
            .and_then(|v| v.as_int())
            .unwrap_or(30) as u64;

        let stat_cache_ttl = config
            .params
            .get("stat_cache_ttl")
            .and_then(|v| v.as_int())
            .unwrap_or(60) as u64;

        let dir_cache = S3ListDirCache::new(cache_max_size, cache_ttl, cache_enabled);
        let stat_cache = S3StatCache::new(cache_max_size, stat_cache_ttl, cache_enabled);

        tracing::info!(
            "S3FS initialized: bucket={}, cache={}",
            client.bucket(),
            cache_enabled
        );

        Ok(Self {
            client: Arc::new(client),
            dir_cache,
            stat_cache,
        })
    }

    /// Normalize path to consistent format
    fn normalize_path(path: &str) -> String {
        if path.is_empty() || path == "/" {
            return "/".to_string();
        }

        let mut result = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{}", path)
        };

        if result.len() > 1 && result.ends_with('/') {
            result.pop();
        }

        while result.contains("//") {
            result = result.replace("//", "/");
        }

        result
    }

    fn decode_glob_token(
        token: Option<&str>,
        path: &str,
        pattern: &str,
        show_hidden: bool,
        level_limit: Option<usize>,
    ) -> Result<S3GlobToken> {
        let scope = Self::glob_token_scope(path, pattern, show_hidden, level_limit);
        match token {
            None => Ok(S3GlobToken {
                scope,
                scan_token: None,
                page_entries: Vec::new(),
                page_offset: 0,
                last_rel_parts: Vec::new(),
            }),
            Some(raw) if raw.is_empty() => {
                Err(Error::invalid_operation("empty continuation token"))
            }
            Some(raw) => {
                let state: S3GlobToken = serde_json::from_str(raw)
                    .map_err(|_| Error::invalid_operation("invalid continuation token"))?;
                if state.scope != scope {
                    return Err(Error::invalid_operation(
                        "continuation token scope mismatch",
                    ));
                }
                Ok(state)
            }
        }
    }

    fn encode_glob_token(state: &S3GlobToken) -> Result<String> {
        // ponytail: the token carries the remaining entries from the current
        // page directly to avoid extra state storage; the ceiling is bounded
        // by `page_size` and the S3 single-page limit of 1000 keys.
        serde_json::to_string(state).map_err(|err| Error::Serialization(err.to_string()))
    }

    fn glob_token_scope(
        path: &str,
        pattern: &str,
        show_hidden: bool,
        level_limit: Option<usize>,
    ) -> String {
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update(pattern.as_bytes());
        hasher.update([0, show_hidden as u8, 0]);
        hasher.update(level_limit.unwrap_or(usize::MAX).to_string().as_bytes());
        format!("{:x}", hasher.finalize())
    }

    fn glob_entries_from_listing_page(
        &self,
        query_root: &str,
        page: &ListTreePage,
        matcher: &PreparedGlob,
        show_hidden: bool,
        level_limit: Option<usize>,
        last_rel_parts: &[String],
    ) -> Result<(Vec<GlobEntry>, Vec<String>)> {
        let ordered = build_tree_entries_from_listing_page(
            query_root,
            &page.objects,
            show_hidden,
            level_limit,
            last_rel_parts,
            |key| self.client.strip_prefix(key),
        )?;

        let mut matched = Vec::new();
        let next_last_rel_parts = ordered
            .last()
            .map(|entry| rel_parts(&entry.rel_path))
            .unwrap_or_else(|| last_rel_parts.to_vec());

        for entry in ordered {
            if matcher.is_match(&entry.rel_path) {
                matched.push(GlobEntry {
                    path: entry.path,
                    rel_path: entry.rel_path,
                    name: entry.info.name,
                    is_dir: entry.info.is_dir,
                });
            }
        }

        Ok((matched, next_last_rel_parts))
    }

    /// Get file name from path
    fn file_name(path: &str) -> String {
        if path == "/" {
            return "/".to_string();
        }
        path.rsplit('/').next().unwrap_or("").to_string()
    }

    /// Chunk size for streaming file reads during grep (64 KiB).
    const GREP_CHUNK_SIZE: u64 = 65536;

    /// Maximum allowed accumulated partial-line buffer to prevent OOM
    /// when processing files with extremely long lines (16 MiB).
    const GREP_MAX_PARTIAL_SIZE: usize = 16_777_216;

    /// Stream a single file in fixed-size chunks, match lines against `re`,
    /// and return matches up to `remaining_limit`.
    async fn grep_one_file(
        &self,
        base_path: &str,
        path: &str,
        file_size: u64,
        re: &RegexMatcher,
        remaining_limit: usize,
        before_context: usize,
        after_context: usize,
    ) -> Result<Vec<GrepMatch>> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);
        let rel_file = relative_match_file(base_path, path);
        let mut reader = S3ChunkReader {
            client: &self.client,
            key: &key,
        };
        grep_stream(
            &rel_file,
            file_size,
            re,
            remaining_limit,
            before_context,
            after_context,
            Self::GREP_CHUNK_SIZE,
            Self::GREP_MAX_PARTIAL_SIZE,
            &mut reader,
        )
        .await
    }

    /// Parallel chunked grep over a pre-collected list of files with
    /// sliding-window concurrency and lock-free early-termination.
    async fn grep_files_concurrent(
        &self,
        base_path: &str,
        files: Vec<(String, u64)>,
        re: &RegexMatcher,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        let options = if options.files_with_matches {
            GrepOptions {
                before_context: 0,
                after_context: 0,
                ..options
            }
        } else {
            options
        };
        let limit = options.node_limit.unwrap_or(usize::MAX);
        let result = Arc::new(Mutex::new(GrepResult::new()));
        let matched_count = Arc::new(AtomicUsize::new(0));
        let reservation = (!options.content_callbacks.is_empty()).then(|| {
            let requested = options.max_threads.unwrap_or_else(default_grep_concurrency);
            GrepThreadReservation::acquire(requested.clamp(1, default_grep_concurrency()))
        });
        let buf_size = reservation
            .as_ref()
            .map_or_else(default_grep_concurrency, |guard| guard.threads())
            .min(files.len());

        let mut stream = stream::iter(files)
            .map(|(path, file_size)| {
                let result = Arc::clone(&result);
                let matched_count = Arc::clone(&matched_count);
                async move {
                    let done = matched_count.load(Ordering::Acquire);
                    if done >= limit {
                        return Ok(());
                    }

                    let remaining = limit.saturating_sub(done);
                    let remaining = if options.files_with_matches {
                        remaining.min(1)
                    } else {
                        remaining
                    };
                    let matches = if options.content_callbacks.is_empty() {
                        let read = self.grep_one_file(
                            base_path,
                            &path,
                            file_size,
                            re,
                            remaining,
                            options.before_context,
                            options.after_context,
                        )
                        .await;
                        read_or_skip(read)?.unwrap_or_default()
                    } else {
                        grep_file_content(self, base_path, &path, re, options, remaining).await?
                    };

                    let mut r = result.lock().unwrap();
                    for m in matches {
                        if r.count >= limit {
                            break;
                        }
                        r.matches.push(m);
                        r.count += 1;
                    }
                    matched_count.store(r.count, Ordering::Release);

                    Ok::<_, Error>(())
                }
            })
            .buffer_unordered(buf_size);

        while let Some(item) = stream.next().await {
            item?;
        }

        let final_result = {
            let mut guard = result.lock().unwrap();
            std::mem::take(&mut *guard)
        };

        Ok(final_result)
    }

    async fn invalidate_created_path(&self, normalized: &str) {
        self.dir_cache.invalidate_parent(normalized).await;
        self.stat_cache.invalidate(normalized).await;
        self.stat_cache
            .invalidate_negative_ancestors(normalized)
            .await;
    }
}

#[async_trait]
impl FileSystem for S3FileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);

        // Check if already exists
        if self.client.head_object(&key).await?.is_some() {
            self.invalidate_created_path(&normalized).await;
            return Err(Error::already_exists(&normalized));
        }

        // Create empty file
        self.client.put_object(&key, bytes::Bytes::new()).await?;

        // Invalidate caches
        self.invalidate_created_path(&normalized).await;

        Ok(())
    }

    async fn mkdir(&self, path: &str, _mode: u32) -> Result<()> {
        let normalized = Self::normalize_path(path);

        // Check if already exists
        if self.client.directory_exists(&normalized).await? {
            self.invalidate_created_path(&normalized).await;
            return Err(Error::already_exists(&normalized));
        }

        // Create directory marker
        self.client.create_directory_marker(&normalized).await?;

        // Invalidate caches
        self.invalidate_created_path(&normalized).await;

        Ok(())
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);

        if normalized == "/" {
            return Err(Error::invalid_operation("cannot remove root directory"));
        }

        let key = self.client.build_key(&normalized);

        // Check if it's a file
        if let Some(meta) = self.client.head_object(&key).await? {
            if !meta.is_dir_marker {
                // Delete file
                self.client.delete_object(&key).await?;
                self.dir_cache.invalidate_parent(&normalized).await;
                self.stat_cache.invalidate(&normalized).await;
                return Ok(());
            }
        }

        // Check if it's a directory
        if self.client.directory_exists(&normalized).await? {
            // Check if directory is empty
            let dir_prefix = format!("{}/", self.client.build_key(&normalized));
            let listing = self.client.list_objects(&dir_prefix, Some("/")).await?;

            if !listing.files.is_empty() || !listing.directories.is_empty() {
                return Err(Error::DirectoryNotEmpty(normalized));
            }

            // Delete directory marker
            let dir_key = format!("{}/", self.client.build_key(&normalized));
            self.client.delete_object(&dir_key).await?;

            self.dir_cache.invalidate_parent(&normalized).await;
            self.dir_cache.invalidate(&normalized).await;
            self.stat_cache.invalidate(&normalized).await;
            return Ok(());
        }

        Err(Error::not_found(&normalized))
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        let normalized = Self::normalize_path(path);

        if normalized == "/" {
            // Delete everything under prefix
            let result = self.client.delete_directory("").await;
            return finalize_remove_all(&self.dir_cache, &self.stat_cache, &normalized, result)
                .await;
        }

        let result = async {
            // Delete the file itself (if it exists as a file)
            let key = self.client.build_key(&normalized);
            self.client.delete_object(&key).await?;

            // Delete directory and all children
            self.client.delete_directory(&normalized).await
        }
        .await;

        // DeleteObjects may succeed for only part of a batch. Always evict the
        // affected cache scope before returning its error so deleted objects do
        // not remain visible until cache expiry.
        finalize_remove_all(&self.dir_cache, &self.stat_cache, &normalized, result).await
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);

        // Preserve existing root and explicit directory-marker key handling.
        let check_directory_first = normalized == "/" || key.ends_with('/');
        if check_directory_first
            && (key.ends_with('/') || self.client.directory_exists(&normalized).await?)
            && self.client.head_object(&key).await?.is_none()
        {
            return Err(Error::IsADirectory(normalized));
        }

        let result = if offset == 0 && size == 0 {
            self.client.get_object(&key).await
        } else {
            self.client.get_object_range(&key, offset, size).await
        };

        // Successful file reads need no directory HEAD or LIST requests.
        match result {
            Err(error @ Error::NotFound(_)) if !check_directory_first => {
                if self.client.directory_exists(&normalized).await? {
                    Err(Error::IsADirectory(normalized))
                } else {
                    Err(error)
                }
            }
            other => other,
        }
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        self.write_owned(path, bytes::Bytes::copy_from_slice(data), offset, flags)
            .await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        _offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);
        let data_len = data.len();

        match flags {
            WriteFlag::CreateNew => {
                if let Err(err) = self.client.put_object_create_new(&key, data).await {
                    if matches!(err, Error::AlreadyExists(_)) {
                        self.invalidate_created_path(&normalized).await;
                    }
                    return Err(err);
                }
            }
            WriteFlag::Append => {
                // S3 objects are immutable; append is read-modify-write with
                // ETag-guarded writes so concurrent writers cannot lose bytes.
                // Normal callers are serialized by PathLock; short bounded
                // backoff only handles writers that bypass that lock.
                const MAX_APPEND_ATTEMPTS: usize = 8;
                const MAX_APPEND_BACKOFF_MS: u64 = 50;
                let append_result: Result<()> = async {
                    for attempt in 0..MAX_APPEND_ATTEMPTS {
                        let Some((mut current, etag)) =
                            self.client.get_object_with_etag(&key).await?
                        else {
                            return Err(Error::NotFound(normalized.clone()));
                        };
                        // Extend the fetched buffer in place so only one combined
                        // object remains alive while the conditional PUT uploads.
                        current.extend_from_slice(&data);
                        if self
                            .client
                            .put_object_if_match(&key, bytes::Bytes::from(current), &etag)
                            .await?
                        {
                            return Ok(());
                        }
                        if attempt + 1 < MAX_APPEND_ATTEMPTS {
                            let delay_ms = (5u64 << attempt.min(4)).min(MAX_APPEND_BACKOFF_MS);
                            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        }
                    }
                    Err(Error::would_block(format!(
                        "S3 append contention for {key}"
                    )))
                }
                .await;
                if let Err(error) = append_result {
                    self.invalidate_created_path(&normalized).await;
                    return Err(error);
                }
            }
            _ => {
                // S3 always replaces the full object for non-exclusive writes.
                self.client.put_object(&key, data).await?;
            }
        }

        // Invalidate caches
        self.invalidate_created_path(&normalized).await;

        Ok(data_len as u64)
    }

    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);
        let Some((current, etag)) = self.client.get_object_with_etag(&key).await? else {
            return Ok(false);
        };
        if current.as_slice() != expected {
            return Ok(false);
        }
        let changed = self
            .client
            .put_object_if_match(&key, bytes::Bytes::copy_from_slice(new_data), &etag)
            .await?;
        if changed {
            self.invalidate_created_path(&normalized).await;
        }
        Ok(changed)
    }

    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);
        let Some((current, etag)) = self.client.get_object_with_etag(&key).await? else {
            return Ok(false);
        };
        if current.as_slice() != expected {
            return Ok(false);
        }
        let changed = self.client.delete_object_if_match(&key, &etag).await?;
        if changed {
            self.dir_cache.invalidate_parent(&normalized).await;
            self.stat_cache.invalidate(&normalized).await;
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

        // Check cache
        if let Some(files) = self.dir_cache.get(&normalized).await {
            return Ok(crate::core::filesystem::apply_read_dir_options(
                files, offset, limit, sort_by, sort_order,
            ));
        }

        // Build prefix for listing
        let prefix = if normalized == "/" {
            if self.client.build_key("").is_empty() {
                String::new()
            } else {
                self.client.build_key("")
            }
        } else {
            format!("{}/", self.client.build_key(&normalized))
        };

        let listing = self.client.list_objects(&prefix, Some("/")).await?;

        let mut files = Vec::new();

        // Add files
        for obj in &listing.files {
            let rel_path = self.client.strip_prefix(&obj.key);
            let name = rel_path.rsplit('/').next().unwrap_or(&rel_path);

            if name.is_empty() {
                continue;
            }

            files.push(FileInfo {
                name: name.to_string(),
                size: obj.size as u64,
                mode: 0o644,
                mod_time: obj.last_modified,
                is_dir: false,
            });
        }

        // Add directories
        for dir_key in &listing.directories {
            let rel_path = self.client.strip_prefix(dir_key);
            let name = rel_path.rsplit('/').next().unwrap_or(&rel_path);

            if name.is_empty() {
                continue;
            }

            files.push(FileInfo {
                name: name.to_string(),
                size: 0,
                mode: 0o755,
                mod_time: SystemTime::now(),
                is_dir: true,
            });
        }

        sort_directory_entries(&mut files);

        // Cache
        self.dir_cache.put(normalized.clone(), files.clone()).await;

        Ok(crate::core::filesystem::apply_read_dir_options(
            files, offset, limit, sort_by, sort_order,
        ))
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let normalized = Self::normalize_path(path);

        // Root always exists
        if normalized == "/" {
            return Ok(FileInfo {
                name: "/".to_string(),
                size: 0,
                mode: 0o755,
                mod_time: SystemTime::now(),
                is_dir: true,
            });
        }

        // Bypass the stat cache when the caller demands fresh backend metadata
        // (e.g. read replicas polling the API-key store for writer-side changes).
        // The sliding-TTL cache would otherwise pin stale size/modTime forever.
        let bypass_cache = FsContextView::current().bypass_cache();

        // Check stat cache
        if !bypass_cache {
            if let Some(cached) = self.stat_cache.get(&normalized).await {
                return cached.ok_or_else(|| Error::not_found(&normalized));
            }
        }

        let key = self.client.build_key(&normalized);

        // Check if it's a file
        if let Some(meta) = self.client.head_object(&key).await? {
            if !meta.is_dir_marker {
                let info = FileInfo {
                    name: Self::file_name(&normalized),
                    size: meta.size as u64,
                    mode: 0o644,
                    mod_time: meta.last_modified,
                    is_dir: false,
                };
                self.stat_cache
                    .put(normalized.clone(), Some(info.clone()))
                    .await;
                return Ok(info);
            }
        }

        // Check if it's a directory
        if self.client.directory_exists(&normalized).await? {
            let info = FileInfo {
                name: Self::file_name(&normalized),
                size: 0,
                mode: 0o755,
                mod_time: SystemTime::now(),
                is_dir: true,
            };
            self.stat_cache
                .put(normalized.clone(), Some(info.clone()))
                .await;
            return Ok(info);
        }

        // Not found
        self.stat_cache.put(normalized.clone(), None).await;
        Err(Error::not_found(&normalized))
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let old_normalized = Self::normalize_path(old_path);
        let new_normalized = Self::normalize_path(new_path);

        if old_normalized == "/" || new_normalized == "/" {
            return Err(Error::invalid_operation("cannot rename root directory"));
        }

        let old_key = self.client.build_key(&old_normalized);

        // Check if old path exists as a file
        if let Some(meta) = self.client.head_object(&old_key).await? {
            if !meta.is_dir_marker {
                // File rename: copy + delete
                let new_key = self.client.build_key(&new_normalized);
                self.client.copy_object(&old_key, &new_key).await?;
                self.client.delete_object(&old_key).await?;

                self.dir_cache.invalidate_parent(&old_normalized).await;
                self.stat_cache.invalidate(&old_normalized).await;
                self.invalidate_created_path(&new_normalized).await;

                return Ok(());
            }
        }

        // Directory rename: copy all children + delete originals
        if self.client.directory_exists(&old_normalized).await? {
            let old_prefix = format!("{}/", self.client.build_key(&old_normalized));
            let new_prefix_base = self.client.build_key(&new_normalized);

            // List all objects under old prefix
            let listing = self.client.list_objects(&old_prefix, None).await?;

            // Copy directory marker
            let old_dir_key = format!("{}/", self.client.build_key(&old_normalized));
            let new_dir_key = format!("{}/", new_prefix_base);

            if self.client.head_object(&old_dir_key).await?.is_some() {
                self.client.copy_object(&old_dir_key, &new_dir_key).await?;
            }

            // Copy all children
            for obj in &listing.files {
                let relative = obj.key.strip_prefix(&old_prefix).unwrap_or(&obj.key);
                let new_key = format!("{}/{}", new_prefix_base, relative);
                self.client.copy_object(&obj.key, &new_key).await?;
            }

            // Delete old directory
            self.client.delete_directory(&old_normalized).await?;

            // Also delete the old directory marker
            let _ = self.client.delete_object(&old_dir_key).await;

            // Invalidate caches
            self.dir_cache.invalidate_prefix(&old_normalized).await;
            self.dir_cache.invalidate_parent(&old_normalized).await;
            self.dir_cache.invalidate_parent(&new_normalized).await;
            self.stat_cache.invalidate_prefix(&old_normalized).await;
            self.stat_cache.invalidate_prefix(&new_normalized).await;
            self.stat_cache
                .invalidate_negative_ancestors(&new_normalized)
                .await;

            return Ok(());
        }

        Err(Error::not_found(&old_normalized))
    }

    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        let src_normalized = Self::normalize_path(src_path);
        let dst_normalized = Self::normalize_path(dst_path);

        if src_normalized == "/" || dst_normalized == "/" {
            return Err(Error::invalid_operation("cannot replace root directory"));
        }

        let src_key = self.client.build_key(&src_normalized);
        let src_meta = self
            .client
            .head_object(&src_key)
            .await?
            .ok_or_else(|| Error::not_found(&src_normalized))?;
        if src_meta.is_dir_marker {
            return Err(Error::invalid_operation(
                "replace only supports files in s3fs",
            ));
        }

        let dst_key = self.client.build_key(&dst_normalized);
        self.client.copy_object(&src_key, &dst_key).await?;
        self.client.delete_object(&src_key).await?;

        self.dir_cache.invalidate_parent(&src_normalized).await;
        self.stat_cache.invalidate(&src_normalized).await;
        self.invalidate_created_path(&dst_normalized).await;

        Ok(())
    }
    async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
        // S3 doesn't support Unix permissions - no-op
        Ok(())
    }

    async fn ensure_parent_dirs(&self, _path: &str, _mode: u32) -> Result<()> {
        // S3 doesn't require directories to exist - no-op
        Ok(())
    }

    async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        let normalized = Self::normalize_path(path);
        let key = self.client.build_key(&normalized);

        // Read current data
        let mut data = self.client.get_object(&key).await?;

        // Truncate
        data.resize(size as usize, 0);

        // Write back
        self.client.put_object(&key, bytes::Bytes::from(data)).await?;

        self.stat_cache.invalidate(&normalized).await;

        Ok(())
    }

    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        let normalized = Self::normalize_path(path);
        let normalized_exclude = options.exclude_path.map(Self::normalize_path);
        let normalized_options = GrepOptions {
            exclude_path: normalized_exclude.as_deref(),
            ..options
        };
        let limit = options.node_limit.unwrap_or(usize::MAX);
        let is_excluded = |path: &str| {
            normalized_options
                .exclude_path
                .is_some_and(|exclude| s3_is_excluded_path(path, exclude))
        };
        if limit == 0 {
            return Ok(GrepResult::new());
        }

        let get_matcher = || match candidate_matcher(pattern, options.case_insensitive) {
            Some(matcher) => Ok(matcher),
            None => {
                let matcher = if options.case_insensitive {
                    RegexMatcher::new_line_matcher(&format!("(?i){}", pattern))
                } else {
                    RegexMatcher::new_line_matcher(pattern)
                };
                matcher.map_err(|e| Error::invalid_operation(format!("Invalid regex: {}", e)))
            }
        };

        if is_candidate_scan() {
            let key = self.client.build_key(&normalized);
            if normalized == "/" || key.ends_with('/') || is_excluded(&normalized) {
                return Ok(GrepResult::new());
            }
            // Candidates are exact keys. Read the current object in one request without
            // consulting cached sizes or probing for a directory when the key is missing.
            let matches = grep_file_content_with_read(
                &normalized,
                &normalized,
                &get_matcher()?,
                normalized_options,
                limit,
                self.client.get_object(&key),
            )
            .await?;
            return Ok(GrepResult {
                count: matches.len(),
                matches,
            });
        }

        let info = self.stat(&normalized).await?;
        let re = get_matcher()?;

        if is_excluded(&normalized) {
            return Ok(GrepResult::new());
        }

        if !info.is_dir {
            let files = vec![(normalized.clone(), info.size)];
            return self
                .grep_files_concurrent(&normalized, files, &re, normalized_options)
                .await;
        }

        let max_depth = if options.recursive {
            options.level_limit
        } else {
            Some(options.level_limit.unwrap_or(1).min(1))
        };
        if max_depth == Some(0) {
            return Ok(GrepResult::new());
        }
        let prefix = if normalized == "/" {
            self.client.build_key("")
        } else {
            format!("{}/", self.client.build_key(&normalized))
        };

        let mut result = GrepResult::new();
        let mut token = None;
        loop {
            let page = self
                .client
                .list_tree_objects_page(&prefix, token.as_deref(), 1000)
                .await?;
            let files = page
                .objects
                .into_iter()
                .filter(|object| !object.is_dir_marker)
                .filter_map(|object| {
                    let path = format!("/{}", self.client.strip_prefix(&object.key));
                    let too_deep = max_depth.is_some_and(|max| {
                        relative_depth(&relative_match_file(&normalized, &path)) > max
                    });
                    (!is_excluded(&path) && !too_deep).then_some((path, object.size as u64))
                })
                .collect::<Vec<_>>();
            if !files.is_empty() {
                let page_options = GrepOptions {
                    node_limit: Some(limit - result.count),
                    ..normalized_options
                };
                let mut matches = self
                    .grep_files_concurrent(&normalized, files, &re, page_options)
                    .await?;
                result.count += matches.count;
                result.matches.append(&mut matches.matches);
                if result.count >= limit {
                    break;
                }
            }

            let Some(next) = page.next_continuation_token else {
                break;
            };
            token = Some(next);
        }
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
        let normalized = Self::normalize_path(path);
        if sort_by.is_some() {
            let mut result = Vec::new();
            let traversal_limit = node_limit.map(|limit| offset.unwrap_or(0).saturating_add(limit));
            self.tree_directory_internal(
                &normalized,
                &normalized,
                show_hidden,
                traversal_limit,
                level_limit,
                sort_by,
                sort_order,
                directories_only,
                &mut result,
            )
            .await?;
            return Ok(crate::core::filesystem::paginate_entries(
                result, offset, node_limit,
            ));
        }

        let prefix = if normalized == "/" {
            self.client.build_key("")
        } else {
            format!("{}/", self.client.build_key(&normalized))
        };

        let objects = self.client.list_tree_objects(&prefix).await?;

        let mut ordered = build_tree_entries_from_flat_listing(
            &normalized,
            &objects,
            show_hidden,
            level_limit,
            |key| self.client.strip_prefix(key),
        )?;
        if directories_only {
            ordered.retain(|entry| entry.info.is_dir);
        }

        Ok(crate::core::filesystem::paginate_entries(
            ordered, offset, node_limit,
        ))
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
        let matcher = PreparedGlob::new(pattern)?;
        if matches!(page_size, Some(0)) {
            return Err(Error::invalid_operation("page_size must be positive"));
        }

        let normalized = Self::normalize_path(path);
        let info = self.stat(&normalized).await?;
        if !info.is_dir {
            return Err(Error::NotADirectory(normalized));
        }

        let prefix = if normalized == "/" {
            self.client.build_key("")
        } else {
            format!("{}/", self.client.build_key(&normalized))
        };
        let mut state = Self::decode_glob_token(
            continuation_token.as_deref(),
            path,
            pattern,
            show_hidden,
            level_limit,
        )?;
        let target_limit = page_size.unwrap_or(usize::MAX);
        let fetch_size = 1000;
        let mut matched = Vec::new();

        loop {
            while state.page_offset < state.page_entries.len() {
                let entry = state.page_entries[state.page_offset].clone();
                state.page_offset += 1;
                matched.push(entry);
                if matched.len() >= target_limit {
                    let next_token = if state.page_offset < state.page_entries.len()
                        || state.scan_token.is_some()
                    {
                        Some(Self::encode_glob_token(&state)?)
                    } else {
                        None
                    };
                    return Ok(GlobPage {
                        entries: matched,
                        next_token,
                    });
                }
            }

            state.page_entries.clear();
            state.page_offset = 0;

            if state.scan_token.is_none() && !state.last_rel_parts.is_empty() {
                break;
            }

            let page = self
                .client
                .list_tree_objects_page(&prefix, state.scan_token.as_deref(), fetch_size)
                .await?;
            state.scan_token = page.next_continuation_token.clone();
            let (entries, next_last_rel_parts) = self.glob_entries_from_listing_page(
                &normalized,
                &page,
                &matcher,
                show_hidden,
                level_limit,
                &state.last_rel_parts,
            )?;
            state.last_rel_parts = next_last_rel_parts;
            if entries.is_empty() {
                if state.scan_token.is_none() {
                    break;
                }
                continue;
            }
            state.page_entries = entries;
        }

        Ok(GlobPage {
            entries: matched,
            next_token: None,
        })
    }
}

/// S3FS Plugin
pub struct S3FSPlugin {
    config_params: Vec<ConfigParameter>,
}

impl S3FSPlugin {
    /// Create a new S3FSPlugin
    pub fn new() -> Self {
        Self {
            config_params: vec![
                ConfigParameter::required_string("bucket", "S3 bucket name"),
                ConfigParameter::optional(
                    "region",
                    "string",
                    "us-east-1",
                    "AWS region",
                ),
                ConfigParameter::optional(
                    "endpoint",
                    "string",
                    "",
                    "Custom S3 endpoint (for MinIO, LocalStack, TOS)",
                ),
                ConfigParameter::optional(
                    "access_key_id",
                    "string",
                    "",
                    "AWS access key ID (falls back to AWS_ACCESS_KEY_ID env)",
                ),
                ConfigParameter::optional(
                    "secret_access_key",
                    "string",
                    "",
                    "AWS secret access key (falls back to AWS_SECRET_ACCESS_KEY env)",
                ),
                ConfigParameter::optional(
                    "use_path_style",
                    "bool",
                    "true",
                    "Use path-style addressing (bucket/key vs bucket.host/key)",
                ),
                ConfigParameter::optional(
                    "prefix",
                    "string",
                    "",
                    "Key prefix for namespace isolation (e.g. 'agfs/')",
                ),
                ConfigParameter::optional(
                    "normalize_encoding_chars",
                    "string",
                    "?#%+@",
                    "Characters to escape in S3 object keys as !HH hexadecimal bytes; empty string disables normalization",
                ),
                ConfigParameter::optional(
                    "directory_marker_mode",
                    "string",
                    "empty",
                    "Directory marker mode: none, empty, nonempty",
                ),
                ConfigParameter::optional(
                    "disable_batch_delete",
                    "bool",
                    "false",
                    "Disable batch delete (DeleteObjects) for S3-compatible services like OSS",
                ),
                ConfigParameter::optional(
                    "auto_detect_content_type",
                    "bool",
                    "false",
                    "Infer S3 object Content-Type from the object key filename extension",
                ),
                ConfigParameter::optional(
                    "cache_enabled",
                    "bool",
                    "true",
                    "Enable caching",
                ),
                ConfigParameter::optional(
                    "cache_max_size",
                    "int",
                    "1000",
                    "Maximum cache entries",
                ),
                ConfigParameter::optional(
                    "cache_ttl",
                    "int",
                    "30",
                    "Directory listing cache TTL in seconds",
                ),
                ConfigParameter::optional(
                    "stat_cache_ttl",
                    "int",
                    "60",
                    "Stat cache TTL in seconds",
                ),
            ],
        }
    }
}

impl Default for S3FSPlugin {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl ServicePlugin for S3FSPlugin {
    fn name(&self) -> &str {
        "s3fs"
    }

    fn version(&self) -> &str {
        "0.1.0"
    }

    fn description(&self) -> &str {
        "S3-backed file system (AWS S3, MinIO, LocalStack, TOS)"
    }

    fn readme(&self) -> &str {
        r#"# S3FS - S3-backed File System

A file system backed by Amazon S3 or S3-compatible object storage.

## Features

- Full POSIX-like file system operations over S3
- Supports AWS S3, MinIO, LocalStack, ByteDance TOS
- Directory simulation via prefix/delimiter + marker objects
- Dual-layer caching (directory listings + stat metadata)
- Range-based reads for partial file access
- Configurable directory marker modes
- Optional configurable key normalization for selected characters

## Configuration

### AWS S3
```yaml
plugins:
  s3fs:
    enabled: true
    path: /s3
    config:
      bucket: my-bucket
      region: us-east-1
```

### MinIO (Local Testing)
```yaml
plugins:
  s3fs:
    enabled: true
    path: /s3
    config:
      bucket: test-bucket
      endpoint: http://localhost:9000
      access_key_id: minioadmin
      secret_access_key: minioadmin
      use_path_style: true
```

### ByteDance TOS
```yaml
plugins:
  s3fs:
    enabled: true
    path: /s3
    config:
      bucket: my-tos-bucket
      region: cn-beijing
      endpoint: https://tos-cn-beijing.volces.com
      use_path_style: false
      directory_marker_mode: nonempty
      normalize_encoding_chars: "?#%+@"
```

### Alibaba Cloud OSS
```yaml
plugins:
  s3fs:
    enabled: true
    path: /s3
    config:
      bucket: my-oss-bucket
      region: cn-beijing
      endpoint: http://s3.oss-cn-beijing.aliyuncs.com
      disable_batch_delete: true
```

## Directory Marker Modes

- `empty` (default): Zero-byte marker objects for directories
- `nonempty`: Single-byte marker (for TOS and services that reject zero-byte objects)
- `none`: No markers, pure prefix-based directory detection

## Key Normalization

- `normalize_encoding_chars: "?#%+@"` (default): escape only `?`, `#`, `%`, `+`, and `@` as `!HH`
- `normalize_encoding_chars: ""`: keep original path segments in object keys
- Characters not listed in `normalize_encoding_chars`, including Chinese and other Unicode characters, remain unchanged

## Notes

- S3 does not support partial/offset writes (always full object replacement)
- chmod is a no-op (S3 has no Unix permissions)
- Rename is implemented as copy + delete
"#
    }

    async fn validate(&self, config: &PluginConfig) -> Result<()> {
        // bucket is required
        if config
            .params
            .get("bucket")
            .and_then(|v| v.as_string())
            .is_none()
        {
            return Err(Error::config("'bucket' is required for S3FS"));
        }

        // Validate directory_marker_mode if provided
        if let Some(mode) = config
            .params
            .get("directory_marker_mode")
            .and_then(|v| v.as_string())
        {
            if !["none", "empty", "nonempty"].contains(&mode) {
                return Err(Error::config(format!(
                    "invalid directory_marker_mode: {} (valid: none, empty, nonempty)",
                    mode
                )));
            }
        }

        if let Some(value) = config.params.get("normalize_encoding_chars") {
            if value.as_string().is_none() {
                return Err(Error::config(
                    "invalid normalize_encoding_chars: expected string",
                ));
            }
        }

        if let Some(value) = config.params.get("auto_detect_content_type") {
            if value.as_bool().is_none() {
                return Err(Error::config(
                    "invalid auto_detect_content_type: expected bool",
                ));
            }
        }

        Ok(())
    }

    async fn initialize(&self, config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        let fs = S3FileSystem::new(&config).await?;
        Ok(Box::new(fs))
    }

    fn config_params(&self) -> &[ConfigParameter] {
        &self.config_params
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Return the scripted S3 response for a grep prefix, delimiter, and page token.
    fn grep_list_fixture(prefix: &str, delimiter: Option<&str>, token: Option<&str>) -> Option<String> {
        if let Some(dir) = prefix.strip_prefix("wide/") {
            return match (dir, delimiter, token) {
                ("", None, None) => Some((0..100).map(|i| {
                    format!("<Contents><Key>wide/d{i:03}/file.txt</Key><Size>5</Size></Contents>")
                }).collect()),
                ("", Some("/"), None) => Some((0..100).map(|i| {
                    format!("<CommonPrefixes><Prefix>wide/d{i:03}/</Prefix></CommonPrefixes>")
                }).collect()),
                (_, Some("/"), None) if dir.ends_with('/') => Some(format!(
                    "<Contents><Key>{prefix}file.txt</Key><Size>5</Size></Contents>"
                )),
                _ => None,
            };
        }
        match (prefix, delimiter, token) {
            ("paged/", None, None) => Some(concat!(
                "<IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken>",
                "<Contents><Key>paged/first.txt</Key><Size>6</Size></Contents>",
            )),
            ("paged/", None, Some("next")) => Some(
                "<IsTruncated>false</IsTruncated><Contents><Key>paged/second.txt</Key><Size>7</Size></Contents>",
            ),
            ("scoped/", None, None) => Some(concat!(
                "<Contents><Key>scoped/allowed/visible.txt</Key><Size>4</Size></Contents>",
                "<Contents><Key>scoped/allowed/deep/beyond.txt</Key><Size>4</Size></Contents>",
                "<Contents><Key>scoped/excluded/hidden.txt</Key><Size>4</Size></Contents>",
            )),
            _ => None,
        }.map(str::to_owned)
    }

    async fn read_fixture(prefix: &str) -> (S3FileSystem, Arc<AtomicUsize>) {
        use crate::core::ConfigValue;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicUsize::new(0));
        let recorded = requests.clone();
        tokio::spawn(async move {
            let mut objects: Vec<(String, String)> = [
                ("prefix/", "root marker"),
                ("prefix/file", "abcdef"),
                ("prefix/empty", ""),
                ("prefix/marker/", ""),
                ("prefix/nonempty/", "directory marker"),
                ("prefix/implicit/child", "child"),
                ("prefix/both", "file"),
                ("prefix/both/child", "child"),
                ("paged/first.txt", "first\n"),
                ("paged/second.txt", "second\n"),
                ("scoped/allowed/visible.txt", "hit\n"),
            ]
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                while !bytes.windows(4).any(|chunk| chunk == b"\r\n\r\n") {
                    let mut chunk = [0; 4096];
                    let n = stream.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&chunk[..n]);
                }
                let request = String::from_utf8(bytes).unwrap();
                let mut parts = request.split_whitespace();
                let method = parts.next().unwrap();
                let target = parts.next().unwrap();
                recorded.fetch_add(1, Ordering::SeqCst);
                let url = url::Url::parse(&format!("http://localhost{target}")).unwrap();
                let key = url.path().strip_prefix("/test-bucket/").unwrap_or("");
                let (mut status, mut body) = if method == "PUT" {
                    objects.push((key.to_string(), String::new()));
                    ("200 OK", String::new())
                } else if let Some((_, prefix)) =
                    url.query_pairs().find(|(name, _)| name == "prefix")
                {
                    let delimiter = url.query_pairs().find(|(name, _)| name == "delimiter");
                    let token = url.query_pairs().find(|(name, _)| name == "continuation-token");
                    if let Some(listing) = grep_list_fixture(
                        &prefix,
                        delimiter.as_ref().map(|(_, value)| value.as_ref()),
                        token.as_ref().map(|(_, value)| value.as_ref()),
                    ) {
                        ("200 OK", format!("<ListBucketResult>{listing}</ListBucketResult>"))
                    } else if ["scoped/", "paged/", "wide/"].into_iter().any(|p| prefix.starts_with(p)) {
                        ("403 Forbidden", "<Error><Code>AccessDenied</Code></Error>".into())
                    } else {
                        let entry = objects
                            .iter()
                            .find(|(key, _)| key.starts_with(prefix.as_ref()));
                        let contents = entry.map_or(String::new(), |(key, _)| {
                            format!("<Contents><Key>{key}</Key></Contents>")
                        });
                        (
                            "200 OK",
                            format!("<ListBucketResult>{contents}</ListBucketResult>"),
                        )
                    }
                } else if key.starts_with("wide/") && key.ends_with("/file.txt") {
                    ("200 OK", "miss\n".to_string())
                } else if key == "prefix/large" {
                    // Model an empty object observed by stat, then replaced by another writer.
                    let body = if method == "HEAD" {
                        String::new()
                    } else {
                        format!("{}hit\n", "miss\n".repeat(40_000))
                    };
                    ("200 OK", body)
                } else if key == "prefix/denied" && method == "HEAD" {
                    ("200 OK", "metadata available".into())
                } else if key == "prefix/denied" {
                    (
                        "403 Forbidden",
                        "<Error><Code>AccessDenied</Code></Error>".into(),
                    )
                } else if let Some((_, content)) = objects.iter().find(|(name, _)| name == key) {
                    ("200 OK", content.clone())
                } else {
                    (
                        "404 Not Found",
                        "<Error><Code>NoSuchKey</Code></Error>".into(),
                    )
                };
                let lowercase = request.to_ascii_lowercase();
                if status == "200 OK" && method == "GET" {
                    if let Some(range) = lowercase
                        .lines()
                        .find_map(|line| line.strip_prefix("range: bytes="))
                    {
                        let (start, end) = range.split_once('-').unwrap();
                        let start = start.parse::<usize>().unwrap();
                        let end = if end.is_empty() {
                            body.len()
                        } else {
                            end.parse::<usize>().unwrap() + 1
                        };
                        body = body[start..end.min(body.len())].to_string();
                        status = "206 Partial Content";
                    }
                }
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    if method == "HEAD" { "" } else { &body }
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let config = PluginConfig {
            params: [
                ("bucket", "test-bucket"),
                ("endpoint", endpoint.as_str()),
                ("prefix", prefix),
                ("access_key_id", "test"),
                ("secret_access_key", "test"),
            ]
            .into_iter()
            .map(|(key, value)| (key.into(), ConfigValue::String(value.into())))
            .collect(),
            ..PluginConfig::default()
        };
        (S3FileSystem::new(&config).await.unwrap(), requests)
    }

    /// Verify S3 matches the current page before requesting another one.
    #[tokio::test]
    async fn test_s3_grep_lists_next_page_only_when_needed() {
        let (fs, requests) = read_fixture("paged").await;
        let options = GrepOptions { recursive: true, node_limit: Some(1), ..Default::default() };
        for (pattern, file, expected_requests) in [("first", "first.txt", 2), ("second", "second.txt", 4)] {
            requests.store(0, Ordering::SeqCst);
            let result = fs.grep("/", pattern, options).await.unwrap();
            assert_eq!(result.count, 1);
            assert_eq!(result.matches[0].file, file);
            assert_eq!(requests.load(Ordering::SeqCst), expected_requests, "{pattern}");
        }
    }

    #[tokio::test]
    async fn test_s3_grep_files_skips_failed_reads_and_callbacks() {
        let (fs, requests) = read_fixture("prefix").await;
        let fs = Arc::new(fs);
        assert!(fs.grep("/denied", "abc", GrepOptions::default()).await.is_err());
        assert_eq!(fs.stat("/large").await.unwrap().size, 0);
        requests.store(0, Ordering::SeqCst);
        let paths = ["/denied", "/implicit", "/missing", "/file", "/large"].map(str::to_owned);
        let out = fs.clone().grep_files(&paths, "abc|hit", GrepOptions::default()).await.unwrap();
        assert_eq!(out.files_scanned, paths.len());
        assert_eq!(out.result.matches.len(), 2);
        assert_eq!(out.result.matches[0].file, "/file");
        assert_eq!(out.result.matches[1].file, "/large");
        assert_eq!(out.result.matches[1].line, 40_001);
        assert_eq!(requests.load(Ordering::SeqCst), paths.len(), "one GET per key");

        let fail: crate::core::types::GrepContentCallback = Arc::new(|path, content| {
            if path == "/file" {
                return Err(Error::PermissionDenied("callback failed".into()));
            }
            Ok(content)
        });
        let options = GrepOptions {
            content_callbacks: &[fail],
            ..GrepOptions::default()
        };
        assert!(matches!(fs.grep("/file", "abc", options).await,
            Err(Error::PermissionDenied(message)) if message == "callback failed"));
        let paths = ["/denied", "/file", "/both"].map(str::to_owned);
        let out = fs.grep_files(&paths, "abc|file", options).await.unwrap();
        assert_eq!(out.files_scanned, 3);
        assert_eq!(out.result.matches.len(), 1);
        assert_eq!(out.result.matches[0].file, "/both");
    }

    /// Verify the HTTP default depth needs one flat LIST for 100 shallow directories.
    #[tokio::test]
    async fn test_s3_grep_default_depth_lists_one_flat_page() {
        let (fs, requests) = read_fixture("wide").await;
        let options = GrepOptions {
            recursive: true,
            level_limit: Some(10),
            ..Default::default()
        };
        let result = fs.grep("/", "hit", options).await.unwrap();
        assert_eq!(result.count, 0);
        assert_eq!(requests.load(Ordering::SeqCst), 101, "one LIST and 100 GETs");
    }

    /// Verify depth and exclusion still filter flat object metadata before any file reads.
    #[tokio::test]
    async fn test_s3_grep_filters_flat_page_before_reads() {
        let (fs, requests) = read_fixture("scoped").await;
        let options = GrepOptions {
            recursive: true,
            level_limit: Some(2),
            exclude_path: Some("/excluded"),
            ..Default::default()
        };
        let result = fs.grep("/", "hit", options).await.unwrap();
        assert_eq!(result.count, 1);
        assert_eq!(result.matches[0].file, "allowed/visible.txt");
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn test_read_files_need_only_one_request() {
        let (fs, requests) = read_fixture("prefix").await;
        for (path, offset, size, expected) in [
            ("/file", 0, 0, "abcdef"),
            ("/file/", 0, 0, "abcdef"),
            ("/file", 0, 3, "abc"),
            ("/file", 1, 3, "bcd"),
            ("/file", 2, 0, "cdef"),
            ("/empty", 0, 0, ""),
            ("/both", 0, 0, "file"),
        ] {
            requests.store(0, Ordering::SeqCst);
            assert_eq!(
                fs.read(path, offset, size).await.unwrap(),
                expected.as_bytes()
            );
            assert_eq!(
                requests.load(Ordering::SeqCst),
                1,
                "{path} offset={offset} size={size}"
            );
        }
    }

    #[tokio::test]
    async fn test_read_preserves_directories_missing_files_and_errors() {
        let (fs, requests) = read_fixture("prefix").await;
        for (path, count) in [
            ("/marker", 2),
            ("/marker/", 2),
            ("/nonempty", 2),
            ("/implicit", 3),
        ] {
            requests.store(0, Ordering::SeqCst);
            assert!(
                matches!(fs.read(path, 0, 0).await, Err(Error::IsADirectory(actual)) if actual == path.trim_end_matches('/'))
            );
            assert_eq!(requests.load(Ordering::SeqCst), count, "{path}");
        }
        requests.store(0, Ordering::SeqCst);
        assert!(
            matches!(fs.read("/missing", 0, 0).await, Err(Error::NotFound(key)) if key == "prefix/missing")
        );
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        for (offset, size) in [(0, 0), (1, 2)] {
            requests.store(0, Ordering::SeqCst);
            let error = fs.read("/denied", offset, size).await.unwrap_err();
            assert!(error.to_string().contains("AccessDenied"));
            assert_eq!(requests.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn test_read_preserves_root_and_marker_key_behavior() {
        let (fs, requests) = read_fixture("prefix").await;
        for path in ["/", ""] {
            requests.store(0, Ordering::SeqCst);
            assert_eq!(fs.read(path, 0, 0).await.unwrap(), b"root marker");
            assert_eq!(requests.load(Ordering::SeqCst), 2);
        }
        assert_eq!(fs.read("/marker//", 0, 0).await.unwrap(), b"");
        let (fs, requests) = read_fixture("missing-prefix").await;
        assert!(matches!(fs.read("/", 0, 0).await, Err(Error::IsADirectory(path)) if path == "/"));
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        let (fs, _) = read_fixture("").await;
        assert!(matches!(fs.read("/", 0, 0).await, Err(Error::Internal(_))));
    }

    #[test]
    fn test_normalize_path() {
        assert_eq!(S3FileSystem::normalize_path(""), "/");
        assert_eq!(S3FileSystem::normalize_path("/"), "/");
        assert_eq!(S3FileSystem::normalize_path("/foo"), "/foo");
        assert_eq!(S3FileSystem::normalize_path("/foo/"), "/foo");
        assert_eq!(S3FileSystem::normalize_path("foo"), "/foo");
        assert_eq!(S3FileSystem::normalize_path("/foo//bar"), "/foo/bar");
    }

    #[test]
    fn test_file_name() {
        assert_eq!(S3FileSystem::file_name("/"), "/");
        assert_eq!(S3FileSystem::file_name("/foo.txt"), "foo.txt");
        assert_eq!(S3FileSystem::file_name("/dir/file.txt"), "file.txt");
    }

    #[tokio::test]
    async fn test_plugin_validate() {
        let plugin = S3FSPlugin::new();

        // Missing bucket should fail
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params: std::collections::HashMap::new(),
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_err());

        // With bucket should pass
        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test-bucket".to_string()),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_ok());
    }

    #[tokio::test]
    async fn test_plugin_validate_marker_mode() {
        let plugin = S3FSPlugin::new();

        // Invalid marker mode
        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "directory_marker_mode".to_string(),
            crate::core::ConfigValue::String("invalid".to_string()),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_err());

        // Valid marker mode
        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "directory_marker_mode".to_string(),
            crate::core::ConfigValue::String("nonempty".to_string()),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_ok());
    }

    #[tokio::test]
    async fn test_plugin_validate_normalize_encoding_chars() {
        let plugin = S3FSPlugin::new();

        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "normalize_encoding_chars".to_string(),
            crate::core::ConfigValue::Bool(true),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_err());

        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "normalize_encoding_chars".to_string(),
            crate::core::ConfigValue::String("?#%+@".to_string()),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_ok());
    }

    #[tokio::test]
    async fn test_plugin_validate_auto_detect_content_type() {
        let plugin = S3FSPlugin::new();

        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "auto_detect_content_type".to_string(),
            crate::core::ConfigValue::String("true".to_string()),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_err());

        let mut params = std::collections::HashMap::new();
        params.insert(
            "bucket".to_string(),
            crate::core::ConfigValue::String("test".to_string()),
        );
        params.insert(
            "auto_detect_content_type".to_string(),
            crate::core::ConfigValue::Bool(true),
        );
        let config = PluginConfig {
            name: "s3fs".to_string(),
            mount_path: "/s3".to_string(),
            params,
            ..PluginConfig::default()
        };
        assert!(plugin.validate(&config).await.is_ok());
    }

    #[tokio::test]
    async fn test_partial_remove_all_error_invalidates_deleted_prefix_caches() {
        let dir_cache = S3ListDirCache::new(10, 60, true);
        let stat_cache = S3StatCache::new(10, 60, true);

        let info = FileInfo {
            name: "file.txt".to_string(),
            size: 1,
            mode: 0o644,
            mod_time: SystemTime::now(),
            is_dir: false,
        };
        dir_cache
            .put("/parent".to_string(), vec![info.clone()])
            .await;
        dir_cache
            .put("/parent/child".to_string(), vec![info.clone()])
            .await;
        dir_cache
            .put("/unrelated".to_string(), vec![info.clone()])
            .await;
        stat_cache
            .put("/parent/child/file.txt".to_string(), Some(info.clone()))
            .await;
        stat_cache
            .put("/unrelated/file.txt".to_string(), Some(info))
            .await;

        let result = finalize_remove_all(
            &dir_cache,
            &stat_cache,
            "/parent/child",
            Err(Error::internal("S3 DeleteObjects partial failure")),
        )
        .await;

        assert!(result.is_err());
        assert!(dir_cache.get("/parent").await.is_none());
        assert!(dir_cache.get("/parent/child").await.is_none());
        assert!(stat_cache.get("/parent/child/file.txt").await.is_none());
        assert!(dir_cache.get("/unrelated").await.is_some());
        assert!(stat_cache.get("/unrelated/file.txt").await.is_some());

        // Same-pod write and cross-pod mkdir AlreadyExists must evict stale negative stat cache.
        let (fs, _) = read_fixture("prefix").await;
        assert!(matches!(fs.stat("/history/a1").await, Err(Error::NotFound(_))));
        fs.write("/history/a1/msg", b"", 0, WriteFlag::Create).await.unwrap();
        assert!(fs.stat("/history/a1").await.unwrap().is_dir);

        assert!(matches!(fs.stat("/history/a2").await, Err(Error::NotFound(_))));
        fs.client
            .put_object(&fs.client.build_key("/history/a2/msg"), bytes::Bytes::new())
            .await
            .unwrap();
        assert!(matches!(fs.mkdir("/history/a2", 0o755).await, Err(Error::AlreadyExists(_))));
        assert!(fs.stat("/history/a2").await.unwrap().is_dir);
    }

    #[test]
    fn test_s3_is_excluded_path() {
        assert!(
            s3_is_excluded_path("/foo", "/"),
            "exclude root excludes everything"
        );
        assert!(s3_is_excluded_path("/a", "/a"), "exclude exact match");
        assert!(s3_is_excluded_path("/a/b", "/a"), "exclude prefix with '/'");
        assert!(s3_is_excluded_path("/a/b/c", "/a"), "exclude nested prefix");

        assert!(
            !s3_is_excluded_path("/ab", "/a"),
            "exclude /a does not exclude /ab"
        );
        assert!(
            !s3_is_excluded_path("/b", "/a"),
            "unrelated path not excluded"
        );
        assert!(s3_is_excluded_path("/a", "/"), "root exclude matches /a");
    }

    #[test]
    fn test_s3_is_excluded_path_root_matches_all() {
        assert!(s3_is_excluded_path("", "/"), "empty string excluded by /");
        assert!(
            s3_is_excluded_path("/anything", "/"),
            "any path excluded by /"
        );
        assert!(
            s3_is_excluded_path("/deep/nested/path", "/"),
            "deep path excluded by /"
        );
    }

    #[test]
    fn test_relative_match_file_cases() {
        for (base, path, expected) in [
            ("/foo", "/foo", "."),
            ("/", "/", "."),
            ("/", "/a", "a"),
            ("/", "/a/b", "a/b"),
            ("/", "/deep/nested/file", "deep/nested/file"),
            ("/a", "/a/b", "b"),
            ("/a", "/a/b/c", "b/c"),
            ("/dir", "/dir/file.txt", "file.txt"),
            ("/a", "/b", "b"),
            ("/x", "/y/z", "y/z"),
            ("/foo/", "/foo/bar", "bar"),
            ("/foo/", "/foo", "."),
            ("/dir", "/dir/", "."),
            ("/dir", "/dir//sub", "sub"),
        ] {
            assert_eq!(
                relative_match_file(base, path),
                expected,
                "{base} -> {path}"
            );
        }
    }

    #[test]
    fn test_relative_depth_cases() {
        for (path, expected) in [
            (".", 0),
            ("", 0),
            ("a", 1),
            ("a/b", 2),
            ("a/b/c", 3),
            ("deep/nested/path/to/file", 5),
            ("a//b", 2),
            ("///", 0),
        ] {
            assert_eq!(relative_depth(path), expected, "{path}");
        }
    }

    #[test]
    fn test_default_grep_concurrency() {
        let n = default_grep_concurrency();
        assert!(n >= 16, "concurrency should be at least 16, got {n}");
        assert!(n <= 100, "concurrency should be at most 100, got {n}");
    }

    // ── Mock ChunkReader for testing grep_stream chunk-boundary logic ──

    /// A mock chunk reader that serves slices from an in-memory byte buffer.
    /// Returns the range `[offset, offset+size)` clamped to `data.len()`.
    struct MockChunkReader {
        data: Vec<u8>,
        reads: usize,
    }

    #[async_trait]
    impl ChunkReader for MockChunkReader {
        async fn read_chunk(&mut self, offset: u64, size: u64) -> Result<Vec<u8>> {
            self.reads += 1;
            let start = offset as usize;
            if start >= self.data.len() {
                return Ok(Vec::new());
            }
            let end = ((offset + size) as usize).min(self.data.len());
            Ok(self.data[start..end].to_vec())
        }
    }

    /// Compile the line pattern used by the S3 streaming tests.
    fn build_re(pattern: &str) -> RegexMatcher {
        RegexMatcher::new_line_matcher(pattern).unwrap()
    }

    /// Run grep_stream against in-memory chunk data.
    async fn grep_chunks(
        data: impl AsRef<[u8]>,
        pattern: &str,
        chunk_size: u64,
        max_partial: usize,
    ) -> Result<Vec<GrepMatch>> {
        let data = data.as_ref().to_vec();
        let file_size = data.len() as u64;
        let mut reader = MockChunkReader { data, reads: 0 };
        let re = build_re(pattern);
        grep_stream(
            "f",
            file_size,
            &re,
            100,
            0,
            0,
            chunk_size,
            max_partial,
            &mut reader,
        )
        .await
    }

    // ── Case  3: invalid regex ──

    /// Apply the line matcher's newline rule in both S3 grep modes.
    #[tokio::test]
    async fn test_s3_grep_uses_line_matcher_with_and_without_callbacks() {
        use crate::core::types::GrepContentCallback;

        let (fs, _) = read_fixture("prefix").await;
        let transform: GrepContentCallback = Arc::new(|_, mut data| {
            data.extend_from_slice(b" transformed");
            Ok(data)
        });
        let callbacks = [transform];
        for (content_callbacks, expected) in [
            (&[][..], "abcdef"),
            (callbacks.as_slice(), "abcdef transformed"),
        ] {
            let options = GrepOptions {
                case_insensitive: true,
                content_callbacks,
                ..Default::default()
            };
            let result = fs.grep("/file", "ABCDEF", options).await.unwrap();
            assert_eq!(result.count, 1);
            assert_eq!(result.matches[0].content, expected);

            let error = fs
                .grep("/file", r"ABCDEF|first\nsecond", options)
                .await
                .unwrap_err();
            assert!(matches!(error, Error::InvalidOperation(_)));
        }
    }

    #[test]
    fn test_grep_invalid_regex() {
        assert!(
            RegexMatcher::new_line_matcher("(unclosed").is_err(),
            "unclosed group should fail"
        );
        assert!(
            RegexMatcher::new_line_matcher("[invalid").is_err(),
            "unclosed character class should fail"
        );
    }

    // ── Case 17: case-insensitive regex construction ──

    #[test]
    fn test_case_insensitive_regex() {
        let re = build_re("(?i)hello");
        assert!(re.is_match(b"HELLO").unwrap(), "uppercase match");
        assert!(re.is_match(b"hello").unwrap(), "lowercase match");
        assert!(re.is_match(b"Hello").unwrap(), "mixed case match");
        assert!(!re.is_match(b"world").unwrap(), "non-match");

        let re2 = build_re("(?i)WORLD");
        assert!(re2.is_match(b"world").unwrap(), "uppercase pattern matches lowercase");
    }

    // ── Case  9: file size exactly equals CHUNK_SIZE (single chunk, with
    // `is_last` determined by `offset + size >= file_size`) ──

    #[tokio::test]
    async fn test_grep_stream_exact_chunk_single() {
        let data = b"hello\nworld\n";
        let matches = grep_chunks(data, ".", data.len() as u64, 1024)
            .await
            .unwrap();

        assert_eq!(matches.len(), 2, "both lines should match '.'");
        assert_eq!(matches[0].line, 1);
        assert_eq!(matches[0].content, "hello");
        assert_eq!(matches[1].line, 2);
        assert_eq!(matches[1].content, "world");
    }

    // ── Case 10: last chunk size exactly equals CHUNK_SIZE (multi-chunk
    // scenario) ──

    #[tokio::test]
    async fn test_grep_stream_last_chunk_exact_size() {
        let data = b"line1\nline2\nline3\nline4\n";
        let matches = grep_chunks(data, "line", 12, 1024).await.unwrap();

        assert_eq!(matches.len(), 4, "all 4 lines should match");
        assert_eq!(matches[3].content, "line4");
    }

    // ── Case 11: line stitching across chunk boundaries ──

    #[tokio::test]
    async fn test_grep_stream_cross_chunk_line() {
        let data = b"hel\nlo wo\nrld\n";
        let matches = grep_chunks(data, "lo", 8, 1024).await.unwrap();

        assert_eq!(matches.len(), 1, "only 'lo wo' contains 'lo'");
        assert_eq!(matches[0].line, 2, "line number should be 2");
        assert_eq!(matches[0].content, "lo wo", "stitched across boundary");
    }

    #[tokio::test]
    async fn test_grep_stream_includes_context_across_chunks() {
        let data = b"first\nbefore\nhit\nafter\n".to_vec();
        let mut reader = MockChunkReader {
            data: data.clone(),
            reads: 0,
        };
        let matches = grep_stream(
            "f",
            data.len() as u64,
            &build_re("hit"),
            100,
            2,
            1,
            8,
            1024,
            &mut reader,
        )
        .await
        .unwrap();

        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].line, 3);
        assert_eq!(
            matches[0].before_context.as_ref().unwrap()[0].content,
            "first"
        );
        assert_eq!(
            matches[0].before_context.as_ref().unwrap()[1].content,
            "before"
        );
        assert_eq!(
            matches[0].after_context.as_ref().unwrap()[0].content,
            "after"
        );
    }

    #[tokio::test]
    async fn test_grep_stream_stops_after_limited_match_context() {
        let data = b"hit\none\ntwo\nunread\nunread\nunread\n".to_vec();
        let mut reader = MockChunkReader {
            data: data.clone(),
            reads: 0,
        };
        let matches = grep_stream(
            "f",
            data.len() as u64,
            &build_re("hit"),
            1,
            0,
            2,
            4,
            1024,
            &mut reader,
        )
        .await
        .unwrap();

        assert_eq!(matches.len(), 1);
        assert_eq!(
            matches[0]
                .after_context
                .as_ref()
                .unwrap()
                .iter()
                .map(|line| line.content.as_str())
                .collect::<Vec<_>>(),
            vec!["one", "two"]
        );
        assert_eq!(reader.reads, 3);
        assert_eq!(matches[0].size, data.len() as u64);
    }

    #[tokio::test]
    async fn test_grep_stream_preserves_utf8_split_across_chunks() {
        let data = "before\n命中\nafter\n".as_bytes();
        let matches = grep_chunks(data, "命中", 9, 1024).await.unwrap();

        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].line, 2);
        assert_eq!(matches[0].content, "命中");
    }

    // ── Case 12: multiple consecutive chunks with no newline ──

    #[tokio::test]
    async fn test_grep_stream_multi_chunk_no_newline() {
        let data = b"abcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()"; // 46 bytes, no \n
        let matches = grep_chunks(data, "xyz", 10, 1024).await.unwrap();

        assert_eq!(matches.len(), 1, "one long line should match");
        assert_eq!(matches[0].line, 1);
        assert!(
            matches[0].content.contains("xyz"),
            "line contains xyz: {}",
            matches[0].content
        );
    }

    // ── Case 13: oversized line > GREP_MAX_PARTIAL_SIZE ──

    #[tokio::test]
    async fn test_grep_stream_line_exceeds_max_partial() {
        let content = "a".repeat(200);
        let matches = grep_chunks(content.as_bytes(), "a", 64, 100).await.unwrap();

        assert!(
            matches.is_empty(),
            "should bail out early when partial exceeds max"
        );
    }

    // ── Case 14: binary content (including invalid UTF-8) ──

    #[tokio::test]
    async fn test_grep_stream_binary_content() {
        let mut data: Vec<u8> = b"hello\nworld\n".to_vec();
        data.extend_from_slice(&[0xff, 0xfe, 0xfd]);
        data.extend_from_slice(b"\nvalid\n");
        let matches = grep_chunks(data, "world", 64, 1024).await.unwrap();

        assert_eq!(
            matches.len(),
            1,
            "should match 'world' despite binary content"
        );
        assert_eq!(matches[0].content, "world");
        assert_eq!(matches[0].line, 2);
    }

    async fn read_test_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(
        String,
        String,
        std::collections::HashMap<String, String>,
        Vec<u8>,
    )> {
        use tokio::io::AsyncReadExt;

        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
                break pos;
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let mut lines = head.split("\r\n");
        let request_line = lines.next()?;
        let mut parts = request_line.split_whitespace();
        let method = parts.next()?.to_string();
        let target = parts.next()?.to_string();
        let mut headers = std::collections::HashMap::new();
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        let content_length = headers
            .get("content-length")
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(0);
        let body_start = header_end + 4;
        while buf.len() < body_start + content_length {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let body_end = (body_start + content_length).min(buf.len());
        Some((method, target, headers, buf[body_start..body_end].to_vec()))
    }

    async fn append_fixture(prefix: &str, conflict_once: bool) -> S3FileSystem {
        use crate::core::ConfigValue;
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let mut objects: std::collections::HashMap<String, (Vec<u8>, String)> =
                std::collections::HashMap::new();
            let mut etag_counter = 0usize;
            let mut conditional_puts = 0usize;
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let Some((method, target, headers, body)) =
                    read_test_http_request(&mut stream).await
                else {
                    continue;
                };
                let url = url::Url::parse(&format!("http://localhost{target}")).unwrap();
                let key = url
                    .path()
                    .strip_prefix("/test-bucket/")
                    .unwrap_or("")
                    .to_string();
                let (status, mut response_headers, response_body): (
                    String,
                    Vec<(String, String)>,
                    Vec<u8>,
                ) = if method == "GET"
                    && url.query().is_some_and(|q| q.contains("list-type=2"))
                {
                    let xml =
                        b"<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
                    ("200 OK".to_string(), Vec::new(), xml.to_vec())
                } else if method == "GET" {
                    match objects.get(&key) {
                        Some((stored, etag)) if headers.contains_key("range") => {
                            let r = headers["range"].strip_prefix("bytes=").unwrap();
                            let (s, e) = r.split_once('-').unwrap();
                            let start: usize = s.parse().unwrap();
                            if stored.is_empty() || start >= stored.len() {
                                let cr = format!("bytes */{}", stored.len());
                                let hdrs = vec![("Content-Range".into(), cr)];
                                let body = b"<Error><Code>InvalidRange</Code></Error>".to_vec();
                                ("416 Range Not Satisfiable".into(), hdrs, body)
                            } else {
                                let last = e.parse().unwrap_or(usize::MAX).min(stored.len() - 1);
                                let cr = format!("bytes {start}-{last}/{}", stored.len());
                                let hdrs = vec![
                                    ("Content-Range".into(), cr),
                                    ("ETag".into(), etag.clone()),
                                ];
                                ("206 Partial Content".into(), hdrs, stored[start..=last].to_vec())
                            }
                        }
                        Some((stored, etag)) => (
                            "200 OK".to_string(),
                            vec![
                                ("Content-Length".to_string(), stored.len().to_string()),
                                ("ETag".to_string(), etag.clone()),
                            ],
                            stored.clone(),
                        ),
                        None => (
                            "404 Not Found".to_string(),
                            vec![(
                                "Content-Length".to_string(),
                                "<Error><Code>NoSuchKey</Code></Error>".len().to_string(),
                            )],
                            b"<Error><Code>NoSuchKey</Code></Error>".to_vec(),
                        ),
                    }
                } else if method == "HEAD" {
                    match objects.get(&key) {
                        Some((stored, etag)) => (
                            "200 OK".to_string(),
                            vec![
                                ("Content-Length".to_string(), stored.len().to_string()),
                                ("ETag".to_string(), etag.clone()),
                            ],
                            Vec::new(),
                        ),
                        None => (
                            "404 Not Found".to_string(),
                            vec![("Content-Length".to_string(), "0".to_string())],
                            Vec::new(),
                        ),
                    }
                } else if method == "PUT" {
                    let if_match = headers.get("if-match").cloned();
                    let simulate_conflict =
                        if_match.is_some() && conflict_once && conditional_puts == 0;
                    conditional_puts += usize::from(if_match.is_some());
                    let current_etag = objects.get(&key).map(|(_, etag)| etag.clone());
                    if simulate_conflict {
                        etag_counter += 1;
                        objects.insert(
                            key.clone(),
                            (b"hello!".to_vec(), format!("\"etag-{etag_counter}\"")),
                        );
                        (
                            "412 Precondition Failed".to_string(),
                            vec![(
                                "Content-Length".to_string(),
                                "<Error><Code>PreconditionFailed</Code></Error>"
                                    .len()
                                    .to_string(),
                            )],
                            b"<Error><Code>PreconditionFailed</Code></Error>".to_vec(),
                        )
                    } else if if_match
                        .as_ref()
                        .is_some_and(|value| current_etag.as_deref() != Some(value.as_str()))
                    {
                        (
                            "412 Precondition Failed".to_string(),
                            vec![(
                                "Content-Length".to_string(),
                                "<Error><Code>PreconditionFailed</Code></Error>"
                                    .len()
                                    .to_string(),
                            )],
                            b"<Error><Code>PreconditionFailed</Code></Error>".to_vec(),
                        )
                    } else {
                        etag_counter += 1;
                        let etag = format!("\"etag-{etag_counter}\"");
                        objects.insert(key.clone(), (body, etag.clone()));
                        (
                            "200 OK".to_string(),
                            vec![("ETag".to_string(), etag)],
                            Vec::new(),
                        )
                    }
                } else {
                    (
                        "200 OK".to_string(),
                        vec![("Content-Length".to_string(), "0".to_string())],
                        Vec::new(),
                    )
                };
                if !response_headers
                    .iter()
                    .any(|(name, _)| name == "Content-Length")
                {
                    response_headers.push((
                        "Content-Length".to_string(),
                        response_body.len().to_string(),
                    ));
                }
                let mut response = format!("HTTP/1.1 {status}\r\nConnection: close\r\n");
                for (name, value) in response_headers {
                    response.push_str(&format!("{name}: {value}\r\n"));
                }
                response.push_str("\r\n");
                stream.write_all(response.as_bytes()).await.unwrap();
                if !response_body.is_empty() {
                    stream.write_all(&response_body).await.unwrap();
                }
            }
        });
        let config = PluginConfig {
            params: [
                ("bucket", "test-bucket"),
                ("endpoint", endpoint.as_str()),
                ("prefix", prefix),
                ("access_key_id", "test"),
                ("secret_access_key", "test"),
            ]
            .into_iter()
            .map(|(key, value)| (key.into(), ConfigValue::String(value.into())))
            .collect(),
            ..PluginConfig::default()
        };
        S3FileSystem::new(&config).await.unwrap()
    }

    #[tokio::test]
    async fn test_s3_append_read_modify_write_and_missing_object() {
        let fs = append_fixture("append", false).await;

        assert_eq!(
            fs.write("/file", b"hello", 0, WriteFlag::Create)
                .await
                .unwrap(),
            5
        );
        assert_eq!(fs.stat("/file").await.unwrap().size, 5);
        assert_eq!(
            fs.write("/file", b" world", 0, WriteFlag::Append)
                .await
                .unwrap(),
            6
        );
        assert_eq!(fs.stat("/file").await.unwrap().size, 11);
        assert_eq!(fs.read("/file", 0, 0).await.unwrap(), b"hello world");
        assert_eq!(fs.read("/file", 6, 5).await.unwrap(), b"world");
        assert_eq!(fs.read("/file", 99, 10).await.unwrap(), b"");
        assert_eq!(
            fs.write("/empty", b"", 0, WriteFlag::Create).await.unwrap(),
            0
        );
        assert_eq!(fs.read("/empty", 0, 64).await.unwrap(), b"");
        assert!(matches!(
            fs.read("/missing", 0, 64).await,
            Err(Error::NotFound(path)) if path == "append/missing" || path == "/missing"
        ));
        assert!(matches!(
            fs.write("/missing", b"data", 0, WriteFlag::Append).await,
            Err(Error::NotFound(path)) if path == "/missing"
        ));
    }

    #[tokio::test]
    async fn test_s3_append_retries_after_etag_conflict() {
        let fs = append_fixture("append_conflict", true).await;

        fs.write("/file", b"hello", 0, WriteFlag::Create)
            .await
            .unwrap();
        assert_eq!(
            fs.write("/file", b" world", 0, WriteFlag::Append)
                .await
                .unwrap(),
            6
        );
        assert_eq!(fs.read("/file", 0, 0).await.unwrap(), b"hello! world");
    }

    #[tokio::test]
    async fn test_grep_stream_binary_content_valid_line_after() {
        let mut data: Vec<u8> = b"first\n".to_vec();
        data.extend_from_slice(&[0xff, 0xfe, 0xfd, b'\n']);
        data.extend_from_slice(b"last\n");
        let matches = grep_chunks(data, "last", 64, 1024).await.unwrap();

        assert_eq!(matches.len(), 1, "should match 'last' after binary line");
        assert_eq!(matches[0].content, "last");
    }
}
