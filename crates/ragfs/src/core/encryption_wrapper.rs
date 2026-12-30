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
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use sha2::{Digest, Sha256};
use tracing::{debug, warn};

use crate::core::internal_names::is_hidden_runtime_lock_name;
use crate::crypto;
use crate::lock::{AutoPathLockAction, PathLockKind, PathLockManager, PathLockRequest};
use crate::shape::SHAPE_MANIFEST_PATH;

use super::context::{FsContextView, FS_CTX};
use super::errors::{Error, Result};
use super::filesystem::{
    apply_read_dir_options, normalize_prefix_path, paginate_entries, FileSystem,
};
use super::types::{
    FileInfo, GlobPage, GrepContentCallback, GrepOptions, GrepResult, ListSortBy, SortOrder,
    TreeEntry, WriteFlag,
};

const SYSTEM_ACCOUNT_ID: &str = "_system";
const TEMP_ROOT_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const TEMP_ROOT_CACHE_CAP: usize = 1024;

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

    /// Capture the request context before grep moves to a blocking worker.
    pub(crate) fn grep_decrypt_callback(&self, path: &str) -> Option<GrepContentCallback> {
        if Self::should_passthrough_content(path) {
            return None;
        }
        let ctx = FS_CTX.try_with(Arc::clone).ok();
        let account: Arc<OnceLock<(String, [u8; 32])>> = Arc::new(OnceLock::new());
        let root_key = self.root_key;
        let account_keys = Arc::clone(&self.account_keys);
        Some(Arc::new(move |path, data| {
            if Self::should_passthrough_content(path) {
                return Ok(data);
            }
            let id = ctx
                .as_ref()
                .map(|ctx| ctx.account_id())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| Error::internal("account_id missing in FsContext"))?;
            let cached = account.get_or_init(|| {
                (id.to_string(), Self::get_account_key(id, &root_key, &account_keys))
            });
            Self::decrypt_content(path, &cached.0, &cached.1, data)
        }))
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

    /// Decode `data` for `path` and `account_id` with `account_key`, returning readable bytes.
    fn decrypt_content(
        path: &str, account_id: &str, account_key: &[u8; 32], data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        match Self::decrypt_envelope(account_key, &data) {
            Ok(plaintext) => Ok(plaintext),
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

    /// Owned-buffer variant of `decrypt_content`; unencrypted passthrough moves the input.
    fn decrypt_content_owned(
        path: &str, account_id: &str, account_key: &[u8; 32], data: bytes::Bytes,
    ) -> Result<bytes::Bytes> {
        match Self::decrypt_envelope(account_key, &data) {
            Ok(plaintext) => Ok(bytes::Bytes::from(plaintext)),
            Err(err) => {
                if !crypto::is_encrypted(&data) {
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
        envelope: bytes::Bytes,
    ) -> Result<u64> {
        let written = match self
            .inner
            .write_owned(temp_path, envelope.clone(), 0, WriteFlag::Create)
            .await
        {
            Ok(written) => written,
            Err(Error::NotFound(_)) => {
                let temp_root = Self::encrypted_temp_root(path);
                self.create_temp_root(&temp_root).await?;
                self.inner
                    .write_owned(temp_path, envelope.clone(), 0, WriteFlag::Create)
                    .await?
            }
            Err(Error::AlreadyExists(_)) => {
                match self.inner.remove(temp_path).await {
                    Ok(()) | Err(Error::NotFound(_)) => {}
                    Err(err) => return Err(err),
                }
                self.inner
                    .write_owned(temp_path, envelope.clone(), 0, WriteFlag::Create)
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

/// Zero-copy slice for owned `Bytes`.
fn slice_bytes_owned(data: bytes::Bytes, offset: u64, size: u64) -> bytes::Bytes {
    let len = data.len() as u64;
    if offset >= len {
        return bytes::Bytes::new();
    }
    let start = offset as usize;
    let end = if size == 0 {
        data.len()
    } else {
        ((offset + size).min(len)) as usize
    };
    data.slice(start..end)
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
        let account_key = Self::get_account_key(&account_id, &self.root_key, &self.account_keys);
        let path = path.to_string();
        let plaintext = tokio::task::spawn_blocking(move || {
            Self::decrypt_content(&path, &account_id, &account_key, data)
        })
        .await
        .map_err(|error| {
            Error::internal(format!("encrypted read blocking task join error: {error}"))
        })??;
        Ok(slice_bytes(plaintext, offset, size))
    }

    async fn read_bytes(&self, path: &str, offset: u64, size: u64) -> Result<bytes::Bytes> {
        if Self::should_passthrough_content(path) {
            return self.inner.read_bytes(path, offset, size).await;
        }

        let data = self.inner.read_bytes(path, 0, 0).await?;
        let account_id = self.require_account_id()?;
        let account_key = Self::get_account_key(&account_id, &self.root_key, &self.account_keys);
        let path = path.to_string();
        let plaintext = tokio::task::spawn_blocking(move || {
            Self::decrypt_content_owned(&path, &account_id, &account_key, data)
        })
        .await
        .map_err(|error| {
            Error::internal(format!("encrypted read blocking task join error: {error}"))
        })??;
        Ok(slice_bytes_owned(plaintext, offset, size))
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        if Self::should_passthrough_content(path) {
            return self.inner.write(path, data, offset, flags).await;
        }
        self.write_owned(path, bytes::Bytes::copy_from_slice(data), offset, flags)
            .await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        if Self::should_passthrough_content(path) {
            return self.inner.write_owned(path, data, offset, flags).await;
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
        let provider_type = self.provider_type;

        let envelope = tokio::task::spawn_blocking(move || -> Result<bytes::Bytes> {
            let file_key: [u8; 32] = rand::random();
            let data_iv: [u8; 12] = rand::random();
            let key_iv: [u8; 12] = rand::random();

            let ct = crypto::aes_gcm_encrypt(&file_key, &data_iv, &data)?;
            let enc_key = crypto::aes_gcm_encrypt(&account_key, &key_iv, &file_key)?;
            Ok(bytes::Bytes::from(crypto::build_envelope(
                provider_type,
                &enc_key,
                &key_iv,
                &data_iv,
                &ct,
            )))
        })
        .await
        .map_err(|error| {
            Error::internal(format!("encrypted write blocking task join error: {error}"))
        })??;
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
            .encrypted_write_inner(path, &temp_path, envelope)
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

    /// Search `path` for `pattern` with `options`, delegating decrypted content through callbacks.
    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        let Some(decrypt) = self.grep_decrypt_callback(path) else {
            return self.inner.grep(path, pattern, options).await;
        };
        if options.node_limit == Some(0) {
            return Ok(GrepResult::new());
        }
        let mut callbacks: Vec<GrepContentCallback> = Vec::with_capacity(options.content_callbacks.len() + 1);
        callbacks.push(decrypt);
        callbacks.extend(options.content_callbacks.iter().cloned());
        let normalized_exclude = options.exclude_path.map(normalize_prefix_path);
        let options = GrepOptions {
            exclude_path: normalized_exclude.as_deref(),
            content_callbacks: &callbacks,
            ..options
        };
        self.inner.grep(path, pattern, options).await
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
                let out_bytes = enc.read_bytes("/mem/a.txt", 6, 6).await.unwrap();
                assert_eq!(out_bytes.as_ref(), b"secret");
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
                assert_eq!(
                    stats
                        .snapshot()
                        .await
                        .get(super::super::stats::FsOperation::Grep)
                        .count,
                    1
                );
                assert_eq!(
                    res.matches[0].size,
                    b"alpha\nNEEDLE here\nbeta".len() as u64
                );
                let files = enc
                    .grep(
                        "/mem",
                        "alpha|NEEDLE",
                        GrepOptions {
                            recursive: true,
                            files_with_matches: true,
                            after_context: 1,
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(files.count, 1);
                assert_eq!(files.matches[0].content, "alpha");
                assert!(files.matches[0].after_context.is_none());
            })
            .await;
    }

    /// Verify explicit callbacks run on decrypted content in order and stop on failure.
    #[tokio::test]
    async fn grep_callbacks_follow_decryption_and_propagate_errors() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        let enc = EncryptionWrappedFS::new(
            inner, [3u8; 32], crypto::PROVIDER_LOCAL, manager, "/mem".to_string(),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let first: GrepContentCallback = {
            let seen = Arc::clone(&seen);
            Arc::new(move |path, mut data| {
                assert_eq!(path, "/a.txt");
                assert_eq!(data, b"secret ALPHA\n");
                seen.lock().unwrap().push(1);
                data.extend_from_slice(b"EXPANDED\n");
                Ok(data)
            })
        };
        let second: GrepContentCallback = {
            let seen = Arc::clone(&seen);
            Arc::new(move |_, data| {
                seen.lock().unwrap().push(2);
                Ok(data)
            })
        };
        let failing: GrepContentCallback =
            Arc::new(|_, _| Err(Error::invalid_operation("callback stop")));
        let callbacks = [first, second];
        let failed_callbacks = [failing];
        FS_CTX.scope(ctx("tenant"), async {
            enc.write("/mem/a.txt", b"secret ALPHA\n", 0, WriteFlag::Create)
                .await
                .unwrap();
            let opts = GrepOptions { recursive: true, content_callbacks: &callbacks, ..Default::default() };
            let res = enc.grep("/mem", "EXPANDED", opts).await.unwrap();
            assert_eq!(res.count, 1);
            assert_eq!(*seen.lock().unwrap(), vec![1, 2]);
            let opts = GrepOptions { recursive: true, content_callbacks: &failed_callbacks, ..Default::default() };
            let err = enc.grep("/mem", "EXPANDED", opts).await.unwrap_err();
            assert!(err.to_string().contains("callback stop"));
            assert_eq!(*seen.lock().unwrap(), vec![1, 2]);
        }).await;
    }

    /// Verify encrypted grep stays tenant-isolated while non-envelope files remain searchable.
    #[tokio::test]
    async fn grep_keeps_tenant_isolation_and_plaintext_fallback() {
        let inner = memfs_stack().await;
        let manager = memfs_pathlock_manager(inner.clone()).await;
        inner.write("/mem/plain.txt", b"TOKEN\n", 0, WriteFlag::Create).await.unwrap();
        let enc = EncryptionWrappedFS::new(
            inner, [4u8; 32], crypto::PROVIDER_LOCAL, manager, "/mem".to_string(),
        );
        FS_CTX.scope(ctx("acct-a"), async {
            enc.write("/mem/enc.txt", b"TOKEN\n", 0, WriteFlag::Create).await.unwrap();
            let opts = GrepOptions { recursive: true, ..Default::default() };
            let res = enc.grep("/mem", "TOKEN", opts).await.unwrap();
            assert_eq!(res.count, 2);
            let err = FS_CTX.scope(ctx("acct-b"), enc.grep("/mem/enc.txt", "TOKEN", GrepOptions::default())).await;
            assert!(matches!(err, Err(Error::Internal(_))));
        }).await;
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
