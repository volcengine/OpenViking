//! Encryption wrapper — a horizontal cross-cutting `FileSystem` layer.
//!
//! Wraps any `FileSystem` and transparently encrypts content on write / decrypts on read using
//! three-layer envelope encryption (see [`crate::crypto`]). It is only inserted into the stack
//! when an encryption config (root_key) is present (see `builder::build_default_stack`); when
//! present, this layer *always* encrypts.
//!
//! Only `read`/`write`/`grep` carry crypto logic; every other trait method is delegated verbatim
//! to `self.inner` so plugin-native behavior/optimizations are preserved.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::{stream, FutureExt, StreamExt};
use lz4::{BlockMode, BlockSize, ContentChecksum, Decoder, EncoderBuilder};
use sha2::{Digest, Sha256};
use tracing::{debug, warn};

use crate::core::internal_names::is_hidden_runtime_lock_name;
use crate::crypto;
use crate::lock::{AutoPathLockAction, PathLockKind, PathLockManager, PathLockRequest};
use crate::shape::SHAPE_MANIFEST_PATH;

use super::context::{FsContextView, FS_CTX};
use super::errors::{Error, Result};
use super::filesystem::{
    apply_read_dir_options, compile_grep_regex, is_excluded_path, normalize_prefix_path,
    paginate_entries, relative_depth, relative_match_file, FileSystem,
};
use super::grep::GrepThreadReservation;
use super::types::{
    FileInfo, GlobPage, GrepMatch, GrepOptions, GrepResult, ListSortBy, SortOrder, TreeEntry, WriteFlag,
};

const SYSTEM_ACCOUNT_ID: &str = "_system";
const TEMP_ROOT_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const TEMP_ROOT_CACHE_CAP: usize = 1024;
#[cfg(test)]
const LZ4_FRAME_MAGIC: &[u8; 4] = &[0x04, 0x22, 0x4d, 0x18];

/// Reject premature EOF because the frame decoder otherwise accepts missing end markers.
struct Lz4FrameBytes<'a>(&'a [u8]);

impl Read for Lz4FrameBytes<'_> {
    /// Fill `buf` from frame bytes, returning a count or an error on premature EOF.
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let count = self.0.read(buf)?;
        if count == 0 && !buf.is_empty() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "incomplete LZ4 frame"));
        }
        Ok(count)
    }
}

/// A `FileSystem` wrapper that applies envelope encryption to file content.
pub struct EncryptionWrappedFS {
    /// Wrapped lower layer (typically `MountableFS`).
    inner: Arc<dyn FileSystem>,
    /// Root key, fixed at construction (immutable).
    root_key: [u8; 32],
    /// Provider marker written into the envelope header (immutable).
    provider_type: u8,
    /// Lazily-derived Account Key cache, keyed by account_id.
    account_keys: Arc<RwLock<HashMap<String, [u8; 32]>>>,
    /// Lazily-warmed temp root cache, keyed by temp_root path.
    temp_root_ready: RwLock<HashMap<String, Instant>>,
    /// PathLock manager for dual-path exact lock on encrypted writes.
    pathlock_manager: Arc<PathLockManager>,
    /// Backend mount prefix used to restore manager-visible backend paths.
    backend_prefix: String,
}

impl EncryptionWrappedFS {
    /// Get the wrapped filesystem for specialized delegation.
    pub(crate) fn inner_fs(&self) -> &Arc<dyn FileSystem> {
        &self.inner
    }

    /// Construct an encryption layer with a pathlock manager for dual-path exact lock.
    pub fn new(
        inner: Arc<dyn FileSystem>,
        root_key: [u8; 32],
        provider_type: u8,
        pathlock_manager: Arc<PathLockManager>,
        backend_prefix: String,
    ) -> Self {
        Self {
            inner,
            root_key,
            provider_type,
            account_keys: Arc::new(RwLock::new(HashMap::new())),
            temp_root_ready: RwLock::new(HashMap::new()),
            pathlock_manager,
            backend_prefix,
        }
    }

    /// Convert one mount-relative path back to the manager's backend path space.
    fn backend_lock_path(&self, path: &str) -> String {
        if self.backend_prefix.is_empty() || self.backend_prefix == "/" {
            return format!("/{}", path.trim_start_matches('/'));
        }
        format!(
            "{}/{}",
            self.backend_prefix.trim_end_matches('/'),
            path.trim_start_matches('/')
        )
    }

    /// Return the cached or derived key for `account_id` using `root_key` and `account_keys`.
    fn get_account_key(
        account_id: &str, root_key: &[u8; 32], account_keys: &RwLock<HashMap<String, [u8; 32]>>,
    ) -> [u8; 32] {
        if let Some(k) = account_keys.read().unwrap().get(account_id) {
            return *k;
        }
        let k = crypto::hkdf_sha256(root_key, account_id.as_bytes());
        account_keys
            .write()
            .unwrap()
            .insert(account_id.to_string(), k);
        k
    }

    /// Read the tenant `account_id` from the task-local context, erroring if absent
    /// (never silently use a wrong/default tenant key).
    fn require_account_id(&self) -> Result<String> {
        FsContextView::current()
            .account_id()
            .map(str::to_string)
            .ok_or_else(|| Error::internal("account_id missing in FsContext"))
    }

    /// Decrypt envelope `data` with `account_key`, returning plaintext or an envelope error.
    fn decrypt_envelope(account_key: &[u8; 32], data: &[u8]) -> Result<Vec<u8>> {
        let (_p, enc_key, key_iv, data_iv, ct) = crypto::parse_envelope(data)?;
        let key_iv: &[u8; 12] = key_iv
            .try_into()
            .map_err(|_| Error::internal("invalid key_iv length in envelope"))?;
        let data_iv: &[u8; 12] = data_iv
            .try_into()
            .map_err(|_| Error::internal("invalid data_iv length in envelope"))?;
        let file_key_bytes = crypto::aes_gcm_decrypt(account_key, key_iv, enc_key)?;
        let file_key: [u8; 32] = file_key_bytes
            .as_slice()
            .try_into()
            .map_err(|_| Error::internal("invalid file key length"))?;
        crypto::aes_gcm_decrypt(&file_key, data_iv, ct)
    }

    /// Check `path` without I/O, returning whether compression should be skipped.
    fn should_skip_compress(path: &str) -> bool {
        let ext = std::path::Path::new(path).extension().and_then(|ext| ext.to_str()).unwrap_or("");
        if ["lz4", "zst", "zstd", "cab", "deb", "rpm", "gzip", "bzip2"]
            .iter().any(|skip| ext.eq_ignore_ascii_case(skip))
        {
            return true;
        }
        mime_guess::from_ext(ext).iter().any(|mime| {
            matches!(mime.type_().as_str(), "image" | "audio" | "video")
                || matches!(
                    mime.essence_str(),
                    "application/zip" | "application/gzip" | "application/x-gzip"
                        | "application/x-bzip2" | "application/x-7z-compressed"
                        | "application/x-rar-compressed" | "application/x-xz"
                        | "application/x-tar" | "application/x-compressed"
                )
        })
    }

    /// Compress eligible `data` for `path`, returning a frame only when it saves bytes.
    fn compress_content(path: &str, data: &[u8]) -> Result<Option<Vec<u8>>> {
        if Self::should_skip_compress(path) {
            return Ok(None);
        }
        let block_size = match data.len() {
            0..=65536 => BlockSize::Max64KB,
            65537..=262144 => BlockSize::Max256KB,
            262145..=1048576 => BlockSize::Max1MB,
            _ => BlockSize::Max4MB,
        };
        let mut encoder = EncoderBuilder::new()
            .block_size(block_size)
            .block_mode(BlockMode::Independent)
            .checksum(ContentChecksum::NoChecksum)
            .block_checksum(lz4::liblz4::BlockChecksum::NoBlockChecksum)
            .build(Vec::new())
            .map_err(|err| Error::internal(format!("LZ4 compression failed: {err}")))?;
        encoder.write_all(data).map_err(|err| Error::internal(format!("LZ4 compression failed: {err}")))?;
        let (compressed, result) = encoder.finish();
        result.map_err(|err| Error::internal(format!("LZ4 compression failed: {err}")))?;
        Ok((compressed.len() < data.len()).then_some(compressed))
    }

    /// Decode `data` for `path` and `account_id` with `account_key`, returning bytes or LZ4 fallback.
    fn decrypt_content(
        path: &str, account_id: &str, account_key: &[u8; 32], data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        match Self::decrypt_envelope(account_key, &data) {
            Ok(plaintext) => {
                // ponytail: suffix rules assume stable filenames; explicit format metadata can remove that limit.
                if Self::should_skip_compress(path) {
                    return Ok(plaintext);
                }
                let mut decoded = Vec::new();
                // ponytail: frame errors return original bytes; format metadata is needed to distinguish corruption.
                if Decoder::new(Lz4FrameBytes(&plaintext)).and_then(|mut decoder| {
                    decoder.read_to_end(&mut decoded)?;
                    decoder.finish().1
                }).is_err() {
                    return Ok(plaintext);
                }
                Ok(decoded)
            }
            Err(err) => {
                if !crypto::is_encrypted(&data) {
                    // ponytail: retain plaintext fallback until existing files are migrated.
                    return Ok(data);
                }
                warn!(
                    path = %path,
                    account_id = %account_id,
                    ciphertext_len = data.len(),
                    encrypted_magic = true,
                    error = %err,
                    "failed to decrypt encrypted RAGFS file"
                );
                Err(err)
            }
        }
    }

    /// Return true for virtual plugin control paths whose read/write payload is protocol data, not
    /// user file content. Those operations must preserve plugin semantics and bypass encryption.
    fn should_passthrough_content(path: &str) -> bool {
        path == "/queue"
            || path.starts_with("/queue/")
            || path == "/serverinfo"
            || path.starts_with("/serverinfo/")
            || Self::is_lock_sidecar(path)
    }

    /// Return true when `path` is a lock sidecar file that must bypass encryption
    /// to preserve `CreateNew` atomicity.
    fn is_lock_sidecar(path: &str) -> bool {
        let name = path.rsplit_once('/').map(|(_, n)| n).unwrap_or(path);
        is_hidden_runtime_lock_name(name)
    }

    /// Return true when one path points at the backend-shape manifest.
    fn is_shape_manifest_path(path: &str) -> bool {
        path == SHAPE_MANIFEST_PATH || path.ends_with(SHAPE_MANIFEST_PATH)
    }

    /// Derive the encryption account domain from a filesystem path.
    ///
    /// `/local/{account_id}/...` paths are tenant-scoped and use that account id. Control or
    /// non-local paths do not encode a tenant and therefore use the reserved system account.
    fn encryption_account_domain(path: &str) -> &str {
        let trimmed = path.trim_start_matches('/');
        let mut parts = trimmed.split('/');
        match (parts.next(), parts.next()) {
            (Some("local"), Some(account_id)) if !account_id.is_empty() => account_id,
            _ => SYSTEM_ACCOUNT_ID,
        }
    }

    /// Reject raw path moves across different encryption account domains.
    fn ensure_same_encryption_domain(old_path: &str, new_path: &str) -> Result<()> {
        let old_account = Self::encryption_account_domain(old_path);
        let new_account = Self::encryption_account_domain(new_path);
        if old_account != new_account {
            return Err(Error::internal(format!(
                "cross-account rename is not supported for encrypted blobs: {:?} -> {:?}",
                old_account, new_account
            )));
        }
        Ok(())
    }

    /// Compute the encrypted temp root directory for a final file path.
    fn encrypted_temp_root(path: &str) -> String {
        let normalized = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{}", path)
        };
        let parts: Vec<&str> = normalized
            .split('/')
            .filter(|part| !part.is_empty())
            .collect();
        match parts.as_slice() {
            ["local", account_id, ..] => format!("/local/{}/temp/.encrypt_stage", account_id),
            [mount_root, _, ..] => format!("/{}/temp/.encrypt_stage", mount_root),
            _ => "/temp/.encrypt_stage".to_string(),
        }
    }

    /// Compute the deterministic encrypted temp-file path for a final file path.
    fn encrypted_temp_path(path: &str) -> String {
        let normalized = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{}", path)
        };
        let temp_root = Self::encrypted_temp_root(&normalized);
        let digest = Sha256::digest(normalized.as_bytes());
        format!("{}/{:x}.encrypt", temp_root, digest)
    }

    /// Return true when a temp-root cache entry is still within TTL.
    fn temp_root_cache_is_fresh(seen_at: Instant, now: Instant) -> bool {
        now.saturating_duration_since(seen_at) <= TEMP_ROOT_CACHE_TTL
    }

    /// Prune expired and over-capacity temp-root cache entries.
    fn prune_temp_root_cache(cache: &mut HashMap<String, Instant>, now: Instant) {
        cache.retain(|_, seen_at| Self::temp_root_cache_is_fresh(*seen_at, now));
        // ponytail: O(n) oldest-entry eviction; switch to a more complex structure only if the cap becomes hot.
        while cache.len() > TEMP_ROOT_CACHE_CAP {
            let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, seen_at)| *seen_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            cache.remove(&oldest_key);
        }
    }

    /// Create the encrypted temp root and refresh its cache entry.
    async fn create_temp_root(&self, temp_root: &str) -> Result<()> {
        let now = Instant::now();
        let probe_path = format!("{temp_root}/.probe");
        self.inner.ensure_parent_dirs(&probe_path, 0o755).await?;

        let mut cache = self.temp_root_ready.write().unwrap();
        cache.insert(temp_root.to_string(), now);
        Self::prune_temp_root_cache(&mut cache, now);
        Ok(())
    }

    /// Write the encrypted envelope to the temp path, retrying on transient errors.
    async fn encrypted_write_inner(
        &self,
        path: &str,
        temp_path: &str,
        envelope: &[u8],
    ) -> Result<u64> {
        let written = match self
            .inner
            .write(temp_path, envelope, 0, WriteFlag::Create)
            .await
        {
            Ok(written) => written,
            Err(Error::NotFound(_)) => {
                let temp_root = Self::encrypted_temp_root(path);
                self.create_temp_root(&temp_root).await?;
                self.inner
                    .write(temp_path, envelope, 0, WriteFlag::Create)
                    .await?
            }
            Err(Error::AlreadyExists(_)) => {
                match self.inner.remove(temp_path).await {
                    Ok(()) | Err(Error::NotFound(_)) => {}
                    Err(err) => return Err(err),
                }
                self.inner
                    .write(temp_path, envelope, 0, WriteFlag::Create)
                    .await?
            }
            Err(err) => return Err(err),
        };
        if written != envelope.len() as u64 {
            return Err(Error::internal(format!(
                "encrypted temp write incomplete: wrote {} of {} bytes",
                written,
                envelope.len()
            )));
        }
        Ok(written)
    }
}

/// Slice `data` by `(offset, size)` with `size == 0` meaning "to end", matching plugin read semantics.
fn slice_bytes(data: Vec<u8>, offset: u64, size: u64) -> Vec<u8> {
    let len = data.len() as u64;
    if offset >= len {
        return Vec::new();
    }
    let start = offset as usize;
    let end = if size == 0 {
        data.len()
    } else {
        ((offset + size).min(len)) as usize
    };
    data[start..end].to_vec()
}

#[async_trait]
impl FileSystem for EncryptionWrappedFS {
    // ── content methods: encryption logic ──

    /// Read `path` at `offset` for `size` bytes, returning decrypted content.
    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        if Self::should_passthrough_content(path) {
            return self.inner.read(path, offset, size).await;
        }

        // The envelope is an indivisible whole, so always read the full blob, decrypt, then slice
        // in memory (matches the legacy Python encryptor behavior). Single-form is guaranteed by
        // the startup probe, so this layer always expects ciphertext.
        let data = self.inner.read(path, 0, 0).await?;
        let account_id = self.require_account_id()?;
        let plaintext = Self::decrypt_content(
            path, &account_id, &Self::get_account_key(&account_id, &self.root_key, &self.account_keys), data,
        )?;
        Ok(slice_bytes(plaintext, offset, size))
    }

    /// Write `data` to `path` with `offset` and `flags`, returning the stored envelope size.
    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        if Self::should_passthrough_content(path) {
            return self.inner.write(path, data, offset, flags).await;
        }

        // The envelope is indivisible: a partial write (offset > 0) would splice a fragment into
        // the middle of ciphertext and corrupt it. Binding writes are always whole-file (offset=0).
        if offset != 0 {
            return Err(Error::internal(
                "encrypted write only supports whole-file write (offset must be 0)",
            ));
        }
        if !matches!(flags, WriteFlag::Create | WriteFlag::Truncate) {
            return Err(Error::internal(
                "encrypted write requires whole-blob replacement (flags must be Create or Truncate)",
            ));
        }
        let account_id = self.require_account_id()?;
        let account_key = Self::get_account_key(&account_id, &self.root_key, &self.account_keys);

        let file_key: [u8; 32] = rand::random();
        let data_iv: [u8; 12] = rand::random();
        let key_iv: [u8; 12] = rand::random();

        let compressed = Self::compress_content(path, data)?;
        let ct = crypto::aes_gcm_encrypt(&file_key, &data_iv, compressed.as_deref().unwrap_or(data))?;
        let enc_key = crypto::aes_gcm_encrypt(&account_key, &key_iv, &file_key)?;
        let envelope = crypto::build_envelope(self.provider_type, &enc_key, &key_iv, &data_iv, &ct);
        let temp_root = Self::encrypted_temp_root(path);
        let temp_path = Self::encrypted_temp_path(path);

        // Ensure temp root exists before acquiring locks (lock resolver needs stat).
        let now = Instant::now();
        let temp_root_ready = self
            .temp_root_ready
            .read()
            .unwrap()
            .get(&temp_root)
            .is_some_and(|seen_at| Self::temp_root_cache_is_fresh(*seen_at, now));
        if !temp_root_ready {
            self.create_temp_root(&temp_root).await?;
        }

        // Acquire dual-path exact lock only when no outer PathLock already covers the final path.
        let final_lock_path = self.backend_lock_path(path);
        let temp_lock_path = self.backend_lock_path(&temp_path);
        let final_request = PathLockRequest {
            path: final_lock_path,
            kind: PathLockKind::Exact,
        };
        let requests = vec![
            PathLockRequest {
                path: temp_lock_path,
                kind: PathLockKind::Exact,
            },
            final_request.clone(),
        ];
        let action = self
            .pathlock_manager
            .resolve_auto_pathlock_action(&[final_request])
            .await
            .map_err(|error| {
                Error::internal(format!("encrypted write lock context error: {error}"))
            })?;
        let action_name = match &action {
            AutoPathLockAction::Disabled => "disabled",
            AutoPathLockAction::Covered(_) => "covered",
            AutoPathLockAction::Acquire => "acquire",
        };
        debug!(path = %path, temp_path = %temp_path, final_lock_path = %requests[1].path, temp_lock_path = %requests[0].path, action = %action_name, "encrypted write resolved pathlock action");
        let lock_guard = match action {
            AutoPathLockAction::Disabled => None,
            AutoPathLockAction::Covered(_) => None,
            AutoPathLockAction::Acquire => Some(
                self.pathlock_manager
                    .acquire_batch(&requests, Duration::from_secs(1), None)
                    .await?,
            ),
        };

        // Release lock on error. On success, release after replace.
        let result = self
            .encrypted_write_inner(path, &temp_path, &envelope)
            .await;
        let replace_result = match result {
            Ok(written) => self.inner.replace(&temp_path, path).await.map(|_| written),
            Err(e) => Err(e),
        };
        // Release an acquired dual-path lock even if replace fails.
        let release_result = match lock_guard.as_ref() {
            Some(guard) => self.pathlock_manager.release(guard).await,
            None => Ok(()),
        };
        match (replace_result, release_result) {
            (Err(error), _) => Err(error),
            (Ok(written), Ok(())) => Ok(written),
            (Ok(_), Err(error)) => Err(Error::internal(format!(
                "encrypted write lock release error: {error}"
            ))),
        }
    }

    /// Search `path` for `pattern` with `options`, returning ordered plaintext matches.
    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        if Self::should_passthrough_content(path) {
            return self.inner.grep(path, pattern, options).await;
        }

        let re = compile_grep_regex(pattern, options.case_insensitive)?;
        let base = normalize_prefix_path(path);
        let excl = options.exclude_path.map(normalize_prefix_path);
        let options = GrepOptions {
            exclude_path: excl.as_deref(),
            ..options
        };
        let mut result = GrepResult::new();
        let limit = options.node_limit.unwrap_or(usize::MAX);
        if limit == 0 {
            return Ok(result);
        }
        let base = base.as_str();
        // Discover files lazily in the same DFS order as the trait default.
        let files = stream::try_unfold(vec![(base.to_string(), None)], |mut stack| async move {
            while let Some((path, is_dir)) = stack.pop() {
                if options.exclude_path.is_some_and(|exclude| is_excluded_path(&path, exclude)) {
                    continue;
                }
                let is_dir = match is_dir {
                    Some(is_dir) => is_dir,
                    None => self.stat(&path).await?.is_dir,
                };
                let depth = relative_depth(&relative_match_file(base, &path));
                if is_dir {
                    if (!options.recursive && path != base)
                        || options.level_limit.is_some_and(|limit| depth >= limit)
                    {
                        continue;
                    }
                    let entries = self.read_dir(&path, None, None, None, None).await?;
                    stack.extend(entries.into_iter().rev().map(|entry| {
                        (format!("{}/{}", path.trim_end_matches('/'), entry.name), Some(entry.is_dir))
                    }));
                } else if !options.level_limit.is_some_and(|limit| depth > limit) {
                    return Ok(Some((path, stack)));
                }
            }
            Ok::<_, Error>(None)
        }).boxed();
        let before = if options.files_with_matches {
            0
        } else {
            options.before_context
        };
        let after = if options.files_with_matches {
            0
        } else {
            options.after_context
        };
        let file_limit = if options.files_with_matches { 1 } else { limit };
        let account = Arc::new(OnceLock::new());
        let ctx = FS_CTX.try_with(Arc::clone).ok();
        let root_key = self.root_key;
        let account_keys = Arc::clone(&self.account_keys);
        let concurrency = std::thread::available_parallelism().map_or(1, |n| n.get());
        let concurrency = options.max_threads.unwrap_or(concurrency).clamp(1, concurrency);
        let reservation = Arc::new(GrepThreadReservation::acquire(concurrency));
        let parallelism = reservation.threads();
        let matches = files.map(|path| {
            let re = re.clone();
            let account = Arc::clone(&account);
            let inner = Arc::clone(&self.inner);
            let ctx = ctx.clone();
            let account_keys = Arc::clone(&account_keys);
            let reservation = Arc::clone(&reservation);
            async move {
                let path = path?;
                let file = relative_match_file(base, &path);
                let read_path = path.clone();
                let read_ctx = ctx.clone();
                let mut read = Box::pin(async move {
                    let read = inner.read(&read_path, 0, 0);
                    match read_ctx {
                        Some(ctx) => FS_CTX.scope(ctx, read).await,
                        None => read.await,
                    }
                });
                let work = move |data: Result<Vec<u8>>| {
                    let _reservation = reservation;
                    let data = data?;
                    let account = if Self::should_passthrough_content(&path) {
                        None
                    } else {
                        let cached = match account.get() {
                            Some(cached) => cached,
                            None => {
                                let id = ctx.as_ref().map(|ctx| ctx.account_id())
                                    .filter(|id| !id.is_empty())
                                    .ok_or_else(|| Error::internal("account_id missing in FsContext"))?;
                                account.get_or_init(|| {
                                    let key = Self::get_account_key(id, &root_key, &account_keys);
                                    Arc::new((id.to_string(), key))
                                })
                            }
                        };
                        Some(Arc::clone(cached))
                    };
                    let content = match account {
                        Some(account) => Self::decrypt_content(&path, &account.0, &account.1, data)?,
                        None => data,
                    };
                    let text = String::from_utf8_lossy(&content);
                    let lines: Vec<_> = text.lines().collect();
                    let mut result = GrepResult::new();
                    for (index, line) in lines.iter().enumerate() {
                        if result.count >= file_limit {
                            break;
                        }
                        if re.is_match(line) {
                            result.matches.push(GrepMatch::from_lines(
                                file.clone(), content.len() as u64, &lines, index, before, after,
                            ));
                            result.count += 1;
                        }
                    }
                    Ok::<_, Error>(result)
                };
                let worker_error = |err| Error::internal(format!("encrypted grep worker failed: {err}"));
                match tokio::task::spawn_blocking(move || {
                    // LocalFS reads finish on this worker; async backends must yield the pool.
                    match read.as_mut().now_or_never() {
                        Some(data) => Ok(work(data)),
                        None => Err((read, work)),
                    }
                }).await.map_err(worker_error)? {
                    Ok(result) => result,
                    Err((read, work)) => {
                        let data = read.await;
                        tokio::task::spawn_blocking(move || work(data)).await.map_err(worker_error)?
                    }
                }
            }
        }).buffered(parallelism);
        futures::pin_mut!(matches);
        while let Some(file_result) = matches.next().await {
            result.matches.extend(file_result?.matches.into_iter().take(limit - result.count));
            result.count = result.matches.len();
            if result.count >= limit {
                break;
            }
        }
        Ok(result)
    }

    // ── non-content methods: explicit verbatim delegation (preserve plugin behavior) ──

    async fn create(&self, path: &str) -> Result<()> {
        if Self::should_passthrough_content(path) {
            return self.inner.create(path).await;
        }

        // Empty files still have content shape: in encrypted mode they must be stored as a valid
        // envelope so later reads do not see a plaintext zero-byte blob.
        self.write(path, b"", 0, WriteFlag::Create).await?;
        Ok(())
    }

    async fn mkdir(&self, path: &str, mode: u32) -> Result<()> {
        self.inner.mkdir(path, mode).await
    }

    async fn remove(&self, path: &str) -> Result<()> {
        self.inner.remove(path).await
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        self.inner.remove_all(path).await
    }

    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<ListSortBy>,
        sort_order: Option<SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        let entries = self.inner.read_dir(path, None, None, None, None).await?;
        let entries = entries
            .into_iter()
            .filter(|entry| entry.name != SHAPE_MANIFEST_PATH.trim_start_matches('/'))
            .collect();
        Ok(apply_read_dir_options(
            entries, offset, limit, sort_by, sort_order,
        ))
    }

    /// List internal directory entries without changing inner filesystem semantics.
    async fn read_internal_dir(&self, path: &str) -> Result<Vec<FileInfo>> {
        self.inner.read_internal_dir(path).await
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        self.inner.stat(path).await
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        // Pure path operation is only safe within the same encryption account domain. Crossing
        // domains would move ciphertext under a different derived account key and make it unreadable.
        Self::ensure_same_encryption_domain(old_path, new_path)?;
        self.inner.rename(old_path, new_path).await
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        self.inner.chmod(path, mode).await
    }

    async fn tree_directory(
        &self,
        path: &str,
        show_hidden: bool,
        node_limit: Option<usize>,
        level_limit: Option<usize>,
        offset: Option<usize>,
        sort_by: Option<ListSortBy>,
        sort_order: Option<SortOrder>,
        directories_only: bool,
    ) -> Result<Vec<TreeEntry>> {
        // Metadata only — no content read, so delegate to preserve plugin-native tree optimizations.
        let entries = self
            .inner
            .tree_directory(
                path,
                show_hidden,
                None,
                level_limit,
                None,
                sort_by,
                sort_order,
                directories_only,
            )
            .await?;
        let entries = entries
            .into_iter()
            .filter(|entry| !Self::is_shape_manifest_path(&entry.path))
            .collect();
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
        let mut page = self
            .inner
            .glob_directory(
                path,
                pattern,
                show_hidden,
                page_size,
                level_limit,
                continuation_token,
            )
            .await?;
        page.entries
            .retain(|entry| !Self::is_shape_manifest_path(&entry.path));
        Ok(page)
    }

    async fn ensure_parent_dirs(&self, path: &str, mode: u32) -> Result<()> {
        self.inner.ensure_parent_dirs(path, mode).await
    }

    // `truncate` and `exists` are intentionally NOT overridden:
    // - truncate default = self.read -> resize -> self.write, which goes through this wrapper and
    //   yields "decrypt whole -> truncate -> re-encrypt whole" (correct; no plugin truncate to lose).
    // - exists default = self.stat(..).is_ok(), unrelated to encryption.
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::context::{FsContextInner, FS_CTX};
    use crate::core::MountableFS;
    use crate::core::PluginConfig;
    use crate::lock::{MemoryPathLockProvider, PathLockConfig, PathLockManager, PathLockProvider};
    use crate::plugins::MemFSPlugin;

    /// Build a memfs plugin config for encryption wrapper tests.
    fn memfs_config(mount_path: &str) -> PluginConfig {
        PluginConfig::single_backend("memfs", mount_path, HashMap::new())
    }

    /// Build a memfs-backed stack mounted at the default path.
    async fn memfs_stack() -> Arc<MountableFS> {
        memfs_stack_at("/mem").await
    }

    /// Build a memfs-backed stack mounted at the provided path for path-sensitive tests.
    async fn memfs_stack_at(mount_path: &str) -> Arc<MountableFS> {
        let m = Arc::new(MountableFS::new());
        m.register_plugin(MemFSPlugin).await;
        m.mount(memfs_config(mount_path)).await.unwrap();
        m
    }

    /// Build a PathLock manager for one test mount stack.
    async fn memfs_pathlock_manager(stack: Arc<MountableFS>) -> Arc<PathLockManager> {
        let provider: Arc<dyn PathLockProvider> = Arc::new(MemoryPathLockProvider::new());
        let manager = Arc::new(PathLockManager::new(
            stack.clone() as Arc<dyn FileSystem>,
            provider,
            PathLockConfig::default(),
        ));
        stack.set_pathlock_manager(manager.clone()).await;
        manager
    }

    fn ctx(account: &str) -> Arc<FsContextInner> {
        Arc::new(FsContextInner::new(account))
    }

    /// Verify frame block sizes at plaintext length boundaries and lossless decoding.
    #[test]
    fn compression_selects_frame_block_size() {
        for (size, block_id) in [
            (64 * 1024, 4), (64 * 1024 + 1, 5),
            (256 * 1024, 5), (256 * 1024 + 1, 6),
            (512 * 1024, 6), (1024 * 1024, 6), (1024 * 1024 + 1, 7),
        ] {
            let data = vec![b'x'; size];
            let frame = EncryptionWrappedFS::compress_content("note.md", &data).unwrap().unwrap();
            assert_eq!((frame[5] >> 4) & 7, block_id, "plaintext size {size}");
            let mut decoded = Vec::new();
            Decoder::new(frame.as_slice()).unwrap().read_to_end(&mut decoded).unwrap();
            assert_eq!(decoded, data);
        }
    }

    /// Verify an encrypted frame written by lz4_flex still yields its original bytes.
    #[test]
    fn compression_reads_legacy_frame() {
        let frame = [
            4, 34, 77, 24, 96, 64, 130, 24, 0, 0, 0, 223, 108, 101, 103, 97, 99, 121,
            32, 102, 114, 97, 109, 101, 10, 13, 0, 1, 96, 102, 114, 97, 109, 101, 10, 0, 0, 0, 0,
        ];
        let key = [9; 32];
        let enc_key = crypto::aes_gcm_encrypt(&key, &[0; 12], &key).unwrap();
        let ct = crypto::aes_gcm_encrypt(&key, &[0; 12], &frame).unwrap();
        let raw = crypto::build_envelope(crypto::PROVIDER_LOCAL, &enc_key, &[0; 12], &[0; 12], &ct);
        assert_eq!(
            EncryptionWrappedFS::decrypt_content("old.md", "t", &key, raw).unwrap(),
            b"legacy frame\nlegacy frame\nlegacy frame\n",
        );
    }

    /// Check compression eligibility for paths and bytes, returning no value.
    #[tokio::test]
    async fn compression_preserves_content() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner.clone(), [9u8; 32], crypto::PROVIDER_LOCAL, manager, "/mem".to_string(),
        );
        let text = b"# title\n".repeat(1024);
        let binary = vec![0xff; 4096];
        let key = crypto::hkdf_sha256(&[9u8; 32], b"t");
        FS_CTX.scope(ctx("t"), async {
            for (path, data, compressed) in [
                ("/mem/note.md", text.as_slice(), true),
                ("/mem/bytes.MD", binary.as_slice(), true),
                ("/mem/note.txt", text.as_slice(), true),
                ("/mem/note.json", text.as_slice(), true), ("/mem/unknown.custom", text.as_slice(), true),
                ("/mem/image.PNG", text.as_slice(), false), ("/mem/audio.mp3", text.as_slice(), false),
                ("/mem/video.MP4", text.as_slice(), false), ("/mem/archive.ZIP", text.as_slice(), false),
                ("/mem/archive.gz", text.as_slice(), false), ("/mem/archive.bz2", text.as_slice(), false),
                ("/mem/archive.7z", text.as_slice(), false), ("/mem/archive.rar", text.as_slice(), false),
                ("/mem/archive.xz", text.as_slice(), false), ("/mem/archive.tar", text.as_slice(), false),
                ("/mem/archive.lz4", text.as_slice(), false), ("/mem/archive.zst", text.as_slice(), false),
                ("/mem/package.cab", text.as_slice(), false), ("/mem/package.deb", text.as_slice(), false),
                ("/mem/package.rpm", text.as_slice(), false), ("/mem/archive.gzip", text.as_slice(), false),
                ("/mem/archive.bzip2", text.as_slice(), false), ("/mem/archive.zstd", text.as_slice(), false),
                ("/mem/short.md", b"x".as_slice(), false),
                ("/mem/empty.md", b"".as_slice(), false),
            ] {
                enc.write(path, data, 0, WriteFlag::Create).await.unwrap();
                let raw = inner.read(path, 0, 0).await.unwrap();
                let payload = EncryptionWrappedFS::decrypt_envelope(&key, &raw).unwrap();
                assert_eq!(payload.starts_with(&[0x04, 0x22, 0x4d, 0x18]), compressed);
                assert_eq!(enc.read(path, 0, 0).await.unwrap(), data);
            }
            assert_eq!(enc.read("/mem/note.md", 2, 5).await.unwrap(), b"title");
            let matches = enc.grep("/mem/note.md", "title", GrepOptions::default()).await.unwrap();
            assert_eq!(matches.count, 1024);
            assert_eq!(matches.matches[0].content, "# title");
            assert_eq!(matches.matches[0].size, text.len() as u64);
            let matches = enc.grep("/mem/note.txt", "title", GrepOptions::default()).await.unwrap();
            assert_eq!(matches.count, 1024);
            let enc_key = crypto::aes_gcm_encrypt(&key, &[0; 12], &key).unwrap();
            let frame = EncryptionWrappedFS::compress_content("note.md", &text).unwrap().unwrap();
            for (path, payload) in [
                ("old.md", b"old".as_slice()), ("bad.md", LZ4_FRAME_MAGIC.as_slice()),
                ("old.lz4", frame.as_slice()), ("truncated.md", &frame[..frame.len() - 4]),
            ] {
                let ct = crypto::aes_gcm_encrypt(&key, &[0; 12], payload).unwrap();
                let raw = crypto::build_envelope(crypto::PROVIDER_LOCAL, &enc_key, &[0; 12], &[0; 12], &ct);
                let out = EncryptionWrappedFS::decrypt_content(path, "t", &key, raw);
                assert_eq!(out.unwrap(), payload);
            }
        }).await;
    }

    #[tokio::test]
    async fn write_then_read_roundtrip_under_ctx() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [9u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );

        FS_CTX
            .scope(ctx("tenant-1"), async {
                enc.write("/mem/a.txt", b"super secret", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                let out = enc.read("/mem/a.txt", 0, 0).await.unwrap();
                assert_eq!(out, b"super secret");
            })
            .await;
    }

    #[tokio::test]
    async fn on_disk_bytes_are_ciphertext_with_envelope() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner.clone(),
            [9u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );

        FS_CTX
            .scope(ctx("tenant-1"), async {
                enc.write("/mem/a.txt", b"plttext", 0, WriteFlag::Create)
                    .await
                    .unwrap();
            })
            .await;

        // Raw read through inner (no encryption layer) yields the envelope bytes.
        let raw = inner.read("/mem/a.txt", 0, 0).await.unwrap();
        assert!(crypto::is_encrypted(&raw), "on-disk must be enveloped");
        assert_ne!(raw, b"plttext");
    }

    #[tokio::test]
    async fn read_without_account_id_errors() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner.clone(),
            [9u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        // Seed an envelope first.
        FS_CTX
            .scope(ctx("tenant-1"), async {
                enc.write("/mem/a.txt", b"x", 0, WriteFlag::Create)
                    .await
                    .unwrap();
            })
            .await;
        // Read with no FS_CTX scope -> account_id missing -> error (not silent ciphertext).
        let err = enc.read("/mem/a.txt", 0, 0).await;
        assert!(err.is_err());
    }

    #[tokio::test]
    async fn read_offset_size_slicing() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [1u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                enc.write("/mem/a.txt", b"0123456789", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                assert_eq!(enc.read("/mem/a.txt", 2, 3).await.unwrap(), b"234");
                assert_eq!(enc.read("/mem/a.txt", 8, 0).await.unwrap(), b"89");
                assert_eq!(enc.read("/mem/a.txt", 100, 0).await.unwrap(), b"");
            })
            .await;
    }

    #[tokio::test]
    async fn grep_matches_encrypted_files() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let inner = Arc::new(super::super::stats_wrapper::StatsWrappedFS::with_arc(inner));
        let stats = inner.stats_collector();
        let enc = EncryptionWrappedFS::new(
            inner,
            [2u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                enc.write(
                    "/mem/a.txt",
                    b"alpha\nNEEDLE here\nbeta",
                    0,
                    WriteFlag::Create,
                )
                .await
                .unwrap();
                stats.reset().await;
                let res = enc
                    .grep(
                        "/mem",
                        "NEEDLE",
                        GrepOptions {
                            recursive: true,
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(res.count, 1);
                assert_eq!(res.matches[0].content, "NEEDLE here");
                assert_eq!(stats.snapshot().await.get(super::super::stats::FsOperation::Stat).count, 1);
                assert_eq!(
                    res.matches[0].size,
                    b"alpha\nNEEDLE here\nbeta".len() as u64
                );
            })
            .await;
    }

    #[tokio::test]
    async fn write_rejects_nonzero_offset() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [2u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                let r = enc.write("/mem/a.txt", b"x", 5, WriteFlag::Create).await;
                assert!(r.is_err());
            })
            .await;
    }

    #[tokio::test]
    async fn create_writes_encrypted_empty_file() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner.clone(),
            [2u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                enc.create("/mem/empty.txt").await.unwrap();
                let plaintext = enc.read("/mem/empty.txt", 0, 0).await.unwrap();
                assert_eq!(plaintext, b"");
            })
            .await;

        let raw = inner.read("/mem/empty.txt", 0, 0).await.unwrap();
        assert!(crypto::is_encrypted(&raw));
    }

    #[tokio::test]
    async fn cross_account_cannot_decrypt() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [3u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("acct-A"), async {
                enc.write("/mem/a.txt", b"owned by A", 0, WriteFlag::Create)
                    .await
                    .unwrap();
            })
            .await;
        // Different account -> different account key -> file-key unwrap fails.
        let bad = FS_CTX
            .scope(ctx("acct-B"), async { enc.read("/mem/a.txt", 0, 0).await })
            .await;
        assert!(bad.is_err());
    }

    #[tokio::test]
    async fn write_rejects_append_flag() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [4u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                enc.write("/mem/a.txt", b"first", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                let appended = enc
                    .write("/mem/a.txt", b"second", 0, WriteFlag::Append)
                    .await;
                assert!(appended.is_err());
            })
            .await;
    }

    #[tokio::test]
    async fn write_rejects_non_replacing_none_flag() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [4u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        FS_CTX
            .scope(ctx("t"), async {
                enc.write("/mem/a.txt", b"first", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                let rewritten = enc.write("/mem/a.txt", b"second", 0, WriteFlag::None).await;
                assert!(rewritten.is_err());
            })
            .await;
    }

    #[tokio::test]
    async fn rename_rejects_cross_account_paths() {
        let inner = memfs_stack_at("/local").await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner,
            [5u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/local".to_string(),
        );
        let result = FS_CTX
            .scope(ctx("acct-a"), async {
                enc.mkdir("/local/acct-a", 0).await.unwrap();
                enc.mkdir("/local/acct-b", 0).await.unwrap();
                enc.write("/local/acct-a/file.txt", b"owned", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                enc.rename("/local/acct-a/file.txt", "/local/acct-b/file.txt")
                    .await
            })
            .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn write_replaces_stale_internal_temp_file_before_publish() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner.clone(),
            [6u8; 32],
            crypto::PROVIDER_LOCAL,
            manager,
            "/mem".to_string(),
        );
        let temp_path =
            "/mem/temp/.encrypt_stage/18d3740a61555bfecb941730d4b708dd3090a1b0ba2fcafe8c696d55c5e4b67a.encrypt";

        inner.ensure_parent_dirs(temp_path, 0o755).await.unwrap();
        inner
            .write(temp_path, b"stale-temp", 0, WriteFlag::Create)
            .await
            .unwrap();

        FS_CTX
            .scope(ctx("tenant-1"), async {
                enc.write("/mem/a.txt", b"fresh", 0, WriteFlag::Create)
                    .await
                    .unwrap();
                let out = enc.read("/mem/a.txt", 0, 0).await.unwrap();
                assert_eq!(out, b"fresh");
            })
            .await;

        assert!(inner.stat(temp_path).await.is_err());
        let raw = inner.read("/mem/a.txt", 0, 0).await.unwrap();
        assert!(crypto::is_encrypted(&raw));
    }

    #[test]
    fn encrypted_temp_path_mapping_matches_python() {
        let cases = [
            (
                "/local/default/resources/note.md",
                "/local/default/temp/.encrypt_stage/823e7fa1698ab91f00481e4960d38764c6d77fa9230a86a0cca178bf87becc93.encrypt",
            ),
            (
                "/local/default/resources/.abstract.md",
                "/local/default/temp/.encrypt_stage/86cb67683e7cee2a07dce5921d450af2b6d5757bec1f05f5c1738b966cdc8edd.encrypt",
            ),
            (
                "/note.md",
                "/temp/.encrypt_stage/71f3eca3f3ad54df082026dd6b40f2f3b2c2ba67b51bb5d24fda5632044c3228.encrypt",
            ),
            (
                ".abstract.md",
                "/temp/.encrypt_stage/2f3429bdbec8a484aec67cd1584e5dd64d8cf139d2fc4b4cca97d9cdc9b66ad3.encrypt",
            ),
        ];

        for (final_path, temp_path) in cases {
            assert_eq!(
                EncryptionWrappedFS::encrypted_temp_path(final_path),
                temp_path
            );
        }
    }
}
