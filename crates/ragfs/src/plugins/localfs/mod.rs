//! LocalFS plugin - Local file system mount
//!
//! This plugin mounts a local directory into RAGFS virtual file system,
//! providing direct access to local files and directories.

use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
#[cfg(test)]
use std::sync::Mutex;
use tokio::sync::Semaphore;

use std::io::{self, ErrorKind, Read, Seek, SeekFrom};

use grep_regex::RegexMatcher;
use grep_searcher::{
    BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkContextKind, SinkMatch,
};
use ignore::{WalkBuilder, WalkState};

use crate::core::context::FsContextView;
use crate::core::errors::{Error, Result};
use crate::core::filesystem::{
    grep_content_bytes, is_internal_grep_name, validate_virtual_path, FileSystem,
};
use crate::core::glob::{decode_offset_token, encode_offset_token, PreparedGlob};
use crate::core::grep::{
    candidate_matcher, default_grep_concurrency, is_candidate_scan, read_or_skip, GrepExecution, GrepLineCollector,
    GrepThreadReservation, CANDIDATE_SCAN,
};
use crate::core::plugin::ServicePlugin;
use crate::core::types::{
    ConfigParameter, ConfigValue, FileInfo, GlobEntry, GlobPage, GrepContextLine, GrepOptions,
    GrepMatch, GrepResult, PluginConfig, WriteFlag,
};

const SERIAL_METADATA_THRESHOLD: usize = 64;
const METADATA_CHUNK_SIZE: usize = 64;
const METADATA_IO_BUDGET: usize = 64;
/// Bound blocking LocalFS syscalls so slow EFS / JuiceFS FUSE mounts cannot
/// exhaust Tokio's shared blocking pool and starve SQLite/crypto/git work.
const DATA_IO_BUDGET: usize = 128;
static METADATA_IO: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(METADATA_IO_BUDGET)));
static DATA_IO: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(DATA_IO_BUDGET)));

/// Hold completed listings or entries awaiting parallel metadata reads.
enum DirectoryListing {
    Ready(Vec<FileInfo>),
    Pending(Vec<io::Result<fs::DirEntry>>),
}

struct LocalGrepSink<'a> {
    file: String,
    collector: GrepLineCollector<'a>,
}

impl<'a> LocalGrepSink<'a> {
    fn new(
        file: String,
        size: u64,
        before_context: usize,
        after_context: usize,
        limit: usize,
        result: &'a mut GrepResult,
    ) -> Self {
        Self {
            collector: GrepLineCollector::new(
                file.clone(),
                size,
                before_context,
                after_context,
                limit,
                result,
            ),
            file,
        }
    }

    fn decode_line(line_number: Option<u64>, bytes: &[u8]) -> io::Result<GrepContextLine> {
        let line_number = line_number.ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "line numbers not enabled")
        })?;
        let content = std::str::from_utf8(bytes)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?
            .trim_end_matches(&['\r', '\n'][..])
            .to_string();
        Ok(GrepContextLine {
            line: line_number,
            content,
        })
    }
}

impl Sink for LocalGrepSink<'_> {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, matched: &SinkMatch<'_>) -> io::Result<bool> {
        let line = Self::decode_line(matched.line_number(), matched.bytes())?;
        Ok(self.collector.consume_line(&self.file, line, true))
    }

    fn context(&mut self, _searcher: &Searcher, context: &SinkContext<'_>) -> io::Result<bool> {
        if context.kind() == &SinkContextKind::Other {
            return Ok(true);
        }
        let line = Self::decode_line(context.line_number(), context.bytes())?;
        Ok(self.collector.consume_line(&self.file, line, false))
    }

    fn context_break(&mut self, _searcher: &Searcher) -> io::Result<bool> {
        self.collector.break_context();
        Ok(!self.collector.limit_reached())
    }
}

/// LocalFS - Local file system implementation
pub struct LocalFileSystem {
    /// Base path of the mounted directory
    base_path: PathBuf,
    /// Grep directories with a parallel walk (for NAS-backed mounts).
    parallel_grep: bool,
    /// Read ignore files during ordinary grep directory traversal.
    grep_respect_ignore_files: bool,
    /// Read listing metadata in parallel for NAS-backed mounts.
    parallel_stat: bool,
}

impl LocalFileSystem {
    /// Create a new LocalFileSystem
    ///
    /// # Arguments
    /// * `base_path` - The local directory path to mount
    ///
    /// # Errors
    /// Returns an error if the base path doesn't exist or is not a directory
    pub fn new(base_path: &str) -> Result<Self> {
        let path = PathBuf::from(base_path);

        // Check if path exists
        if !path.exists() {
            return Err(Error::plugin(format!(
                "base path does not exist: {}",
                base_path
            )));
        }

        // Check if it's a directory
        if !path.is_dir() {
            return Err(Error::plugin(format!(
                "base path is not a directory: {}",
                base_path
            )));
        }

        // Canonicalize to stabilize prefix stripping.
        let canonical = fs::canonicalize(&path)
            .map_err(|e| Error::plugin(format!("failed to canonicalize base path: {}", e)))?;

        Ok(Self {
            base_path: canonical,
            parallel_grep: false,
            grep_respect_ignore_files: true,
            parallel_stat: false,
        })
    }

    /// Enable the parallel grep walk for this mount.
    ///
    /// Intended for locally-mounted NAS volumes where per-file I/O latency
    /// dominates: directory traversal switches from the sequential
    /// `WalkBuilder::build()` iterator to `WalkBuilder::build_parallel()`
    /// with the shared grep concurrency window.
    pub fn with_parallel_grep(mut self, enabled: bool) -> Self {
        self.parallel_grep = enabled;
        self
    }

    /// Control ignore-file discovery independently of hidden-file filtering.
    pub fn with_grep_respect_ignore_files(mut self, enabled: bool) -> Self {
        self.grep_respect_ignore_files = enabled;
        self
    }

    pub(crate) fn parallel_grep_enabled(&self) -> bool {
        self.parallel_grep
    }

    /// Set bounded listing metadata reads using `enabled` and return this mount.
    pub fn with_parallel_stat(mut self, enabled: bool) -> Self {
        self.parallel_stat = enabled;
        self
    }

    /// Resolve a virtual path to actual local path
    pub(crate) fn resolve_path(&self, path: &str) -> Result<PathBuf> {
        validate_virtual_path(path)?;

        // Remove leading slash to make it relative
        let relative = path.strip_prefix('/').unwrap_or(path);
        if Path::new(relative).is_absolute() {
            return Err(Error::invalid_path(path));
        }

        // Join with base path
        if relative.is_empty() {
            Ok(self.base_path.clone())
        } else {
            Ok(self.base_path.join(relative))
        }
    }

    #[cfg(windows)]
    fn windows_file_identity(file: &fs::File) -> Result<(u32, u64)> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };

        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `file` owns a live OS handle and `info` points to valid,
        // writable storage for the duration of this call.
        let succeeded =
            unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info as *mut _) };
        if succeeded == 0 {
            return Err(Error::plugin(format!(
                "failed to inspect open CAS file: {}",
                std::io::Error::last_os_error()
            )));
        }

        let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok((info.dwVolumeSerialNumber, file_index))
    }

    /// Return whether an open file still identifies the file currently stored at `path`.
    fn open_file_matches_path(file: &fs::File, path: &Path) -> Result<bool> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let open_metadata = file
                .metadata()
                .map_err(|e| Error::plugin(format!("failed to stat open CAS file: {}", e)))?;
            let path_metadata = match fs::metadata(path) {
                Ok(metadata) => metadata,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(e) => {
                    return Err(Error::plugin(format!(
                        "failed to stat CAS path '{}': {}",
                        path.display(),
                        e
                    )));
                }
            };
            Ok(open_metadata.dev() == path_metadata.dev()
                && open_metadata.ino() == path_metadata.ino())
        }
        #[cfg(windows)]
        {
            let path_file = match fs::File::open(path) {
                Ok(path_file) => path_file,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(e) => {
                    return Err(Error::plugin(format!(
                        "failed to open CAS path '{}': {}",
                        path.display(),
                        e
                    )));
                }
            };
            Ok(Self::windows_file_identity(file)? == Self::windows_file_identity(&path_file)?)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (file, path);
            Err(Error::invalid_operation(
                "CAS file identity checks are unsupported on this platform",
            ))
        }
    }

    /// Replace local file content only when the locked file content matches `expected`.
    fn compare_and_write_locked(
        local_path: PathBuf,
        expected: Vec<u8>,
        new_data: Vec<u8>,
    ) -> Result<bool> {
        use std::io::{Read, Seek, SeekFrom, Write};

        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&local_path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    Error::NotFound(local_path.to_string_lossy().to_string())
                } else {
                    Error::plugin(format!("failed to open file for compare_and_write: {}", e))
                }
            });
        let file = match file {
            Ok(file) => file,
            Err(Error::NotFound(_)) => return Ok(false),
            Err(e) => return Err(e),
        };
        let mut lock = filelocks::LockOptions::new()
            .backend(filelocks::LockBackend::Fcntl)
            .lock(
                file,
                filelocks::LockKind::Exclusive,
                filelocks::LockMode::NonBlocking,
            )
            .map_err(|e| Self::map_lock_error("compare_and_write", &e.to_string()))?;
        let file = lock.file_mut();
        if !Self::open_file_matches_path(&file, &local_path)? {
            return Ok(false);
        }

        let mut current = Vec::new();
        file.seek(SeekFrom::Start(0))
            .map_err(|e| Error::plugin(format!("failed to seek for compare_and_write: {}", e)))?;
        file.read_to_end(&mut current)
            .map_err(|e| Error::plugin(format!("failed to read for compare_and_write: {}", e)))?;
        if current != expected {
            return Ok(false);
        }

        file.set_len(0).map_err(|e| {
            Error::plugin(format!("failed to truncate for compare_and_write: {}", e))
        })?;
        file.seek(SeekFrom::Start(0))
            .map_err(|e| Error::plugin(format!("failed to rewind for compare_and_write: {}", e)))?;
        file.write_all(&new_data)
            .map_err(|e| Error::plugin(format!("failed to write for compare_and_write: {}", e)))?;
        file.sync_data()
            .map_err(|e| Error::plugin(format!("failed to sync for compare_and_write: {}", e)))?;
        Ok(true)
    }

    /// Remove a local file only when the locked file content matches `expected`.
    fn compare_and_remove_locked(local_path: PathBuf, expected: Vec<u8>) -> Result<bool> {
        use std::io::{Read, Seek, SeekFrom};

        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&local_path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    Error::NotFound(local_path.to_string_lossy().to_string())
                } else {
                    Error::plugin(format!("failed to open file for compare_and_remove: {}", e))
                }
            });
        let file = match file {
            Ok(file) => file,
            Err(Error::NotFound(_)) => return Ok(false),
            Err(e) => return Err(e),
        };
        let mut lock = filelocks::LockOptions::new()
            .backend(filelocks::LockBackend::Fcntl)
            .lock(
                file,
                filelocks::LockKind::Exclusive,
                filelocks::LockMode::NonBlocking,
            )
            .map_err(|e| Self::map_lock_error("compare_and_remove", &e.to_string()))?;
        let file = lock.file_mut();
        if !Self::open_file_matches_path(&file, &local_path)? {
            return Ok(false);
        }

        let mut current = Vec::new();
        file.seek(SeekFrom::Start(0))
            .map_err(|e| Error::plugin(format!("failed to seek for compare_and_remove: {}", e)))?;
        file.read_to_end(&mut current)
            .map_err(|e| Error::plugin(format!("failed to read for compare_and_remove: {}", e)))?;
        if current != expected {
            return Ok(false);
        }

        fs::remove_file(&local_path).map_err(|e| {
            Error::plugin(format!("failed to remove for compare_and_remove: {}", e))
        })?;
        Ok(true)
    }

    /// Map a non-blocking file-lock acquisition error into a retryable filesystem error.
    fn map_lock_error(operation: &str, error: &str) -> Error {
        if error.to_ascii_lowercase().contains("would block") {
            return Error::would_block(format!("failed to lock for {operation}: {error}"));
        }
        Error::plugin(format!("failed to lock for {operation}: {error}"))
    }

    /// Read target metadata for an entry, returning None when its target no longer exists.
    fn read_entry_metadata(entry: &fs::DirEntry) -> Result<Option<fs::Metadata>> {
        match fs::metadata(entry.path()) {
            Ok(metadata) => Ok(Some(metadata)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(Error::plugin(format!("failed to get metadata: {}", error))),
        }
    }

    /// Return target file information for `entry`, or None if its target disappeared.
    fn read_entry_info(entry: fs::DirEntry) -> Result<Option<FileInfo>> {
        Ok(Self::read_entry_metadata(&entry)?.map(|metadata| FileInfo::new(
            entry.file_name().to_string_lossy().to_string(),
            metadata.len(),
            if metadata.is_dir() { 0o755 } else { 0o644 },
            metadata.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
            metadata.is_dir(),
        )))
    }

    /// Return name and directory flag for internal scans without per-entry metadata reads.
    ///
    /// Symlinks still follow their target to preserve `read_dir` semantics; regular
    /// entries use the directory entry type (d_type) directly. Metadata fields other
    /// than `name` and `is_dir` are placeholders.
    fn read_internal_entry_info(entry: fs::DirEntry) -> Result<Option<FileInfo>> {
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(Error::plugin(format!("failed to get file type: {}", error)));
            }
        };
        if file_type.is_symlink() {
            return Ok(Self::read_entry_metadata(&entry)?.map(|metadata| FileInfo::new(
                entry.file_name().to_string_lossy().to_string(),
                metadata.len(),
                if metadata.is_dir() { 0o755 } else { 0o644 },
                metadata.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
                metadata.is_dir(),
            )));
        }
        let is_dir = file_type.is_dir();
        Ok(Some(FileInfo::new(
            entry.file_name().to_string_lossy().to_string(),
            0,
            if is_dir { 0o755 } else { 0o644 },
            std::time::SystemTime::UNIX_EPOCH,
            is_dir,
        )))
    }

    /// Open a local directory and collect its raw entries with stable error mapping.
    fn open_dir_entries(
        local_path: &Path,
        path: &str,
    ) -> Result<Vec<io::Result<fs::DirEntry>>> {
        let entries = fs::read_dir(local_path).map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                return Error::NotFound(path.to_string());
            }
            if error.kind() == ErrorKind::NotADirectory {
                return Error::NotADirectory(path.to_string());
            }
            match fs::metadata(local_path) {
                Ok(metadata) if !metadata.is_dir() => Error::NotADirectory(path.to_string()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    Error::NotFound(path.to_string())
                }
                _ => Error::plugin(format!("failed to read directory: {}", error)),
            }
        })?;
        Ok(entries.collect())
    }

    fn read_file_range(path: &Path, offset: u64, size: u64) -> io::Result<Vec<u8>> {
        let mut file = fs::File::open(path)?;
        let is_stream = match file.seek(SeekFrom::Start(offset)) {
            Ok(_) => false,
            Err(error) if offset == 0 || error.kind() == ErrorKind::NotSeekable => true,
            Err(error) => {
                // A filesystem may reject positions beyond its maximum file offset.
                let invalid_offset =
                    offset > i64::MAX as u64 || error.kind() == ErrorKind::InvalidInput;
                if invalid_offset {
                    let metadata = file.metadata()?;
                    if metadata.is_file() && offset >= metadata.len() {
                        return Ok(Vec::new());
                    }
                }
                return Err(error);
            }
        };
        if is_stream && offset != 0 {
            // Discard the prefix of the stream without storing it in memory.
            let skipped = io::copy(&mut (&mut file).take(offset), &mut io::sink())?;
            if skipped < offset {
                return Ok(Vec::new());
            }
        }

        let limit = if size == 0 { u64::MAX } else { size };
        let mut data = Vec::new();
        let mut reader = (&mut file).take(limit);
        reader.read_to_end(&mut data)?;

        if is_stream && size != 0 && reader.limit() == 0 {
            // Keep the read end open through EOF so stream writers can finish.
            io::copy(&mut file, &mut io::sink())?;
        }
        Ok(data)
    }

    /// Map a failed local read, probing the path when the raw error is ambiguous.
    fn map_read_error(local_path: &Path, path: &str, error: std::io::Error) -> Error {
        if matches!(
            error.kind(),
            ErrorKind::NotFound | ErrorKind::IsADirectory | ErrorKind::NotADirectory
        ) {
            return Self::map_error(path, error);
        }
        match fs::metadata(local_path) {
            Err(metadata_error) if metadata_error.kind() == ErrorKind::NotFound => {
                Error::NotFound(path.to_string())
            }
            Ok(metadata) if metadata.is_dir() => Error::plugin(format!("is a directory: {}", path)),
            _ => Self::map_error(path, error),
        }
    }

    /// Map local file failures into stable filesystem error categories.
    fn map_error(path: &str, error: std::io::Error) -> Error {
        if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) {
            return Error::NotFound(path.to_string());
        }
        if error.kind() == ErrorKind::IsADirectory {
            return Error::plugin(format!("is a directory: {}", path));
        }
        Error::plugin(format!("failed to read file: {}", error))
    }

    /// Run blocking local filesystem work on Tokio's shared blocking pool.
    async fn run_blocking_fs<T, F>(job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T> + Send + 'static,
    {
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::spawn_blocking(job)
                .await
                .map_err(|e| Error::Internal(format!("spawn_blocking failed: {}", e)))?
        } else {
            job()
        }
    }

    /// Run `job` under the shared metadata budget and return its result.
    async fn run_metadata_io<T, F>(job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T> + Send + 'static,
    {
        let permit = METADATA_IO.clone().acquire_owned().await
            .map_err(|e| Error::Internal(format!("metadata I/O budget closed: {}", e)))?;
        Self::run_blocking_fs(move || {
            let _permit = permit;
            job()
        }).await
    }

    /// Run content read/write work under its own bounded blocking budget.
    async fn run_data_io<T, F>(job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T> + Send + 'static,
    {
        let permit = DATA_IO.clone().acquire_owned().await
            .map_err(|e| Error::Internal(format!("data I/O budget closed: {}", e)))?;
        Self::run_blocking_fs(move || {
            let _permit = permit;
            job()
        }).await
    }

    /// Convert an exclude path (plugin-relative "virtual mount" form, often starts with "/")
    /// into a query-root-relative path.
    ///
    /// Contract:
    /// - Returns `Some(".")` when the exclude path covers the entire query root (exclude all).
    /// - Returns `Some(rel)` when the exclude path is under the query root (so it can be
    ///   compared with `file_virtual`, which is always query-root-relative).
    /// - Returns `None` when the exclude path is outside the query root (no effect).
    fn exclude_to_query_root_relative_path(
        base_path: &Path,
        query_root_local: &Path,
        exclude_path: &str,
    ) -> Option<String> {
        let p = exclude_path.trim_end_matches('/');
        if p.is_empty() {
            return Some(".".to_string());
        }

        let exclude_local = Self::resolve_virtual_path(base_path, p);

        // If the exclude prefix includes the query root itself, exclude everything under the query root.
        if query_root_local == exclude_local
            || query_root_local.strip_prefix(&exclude_local).is_ok()
        {
            return Some(".".to_string());
        }

        // If exclude is under query root, convert it to query-root-relative.
        let rel = exclude_local.strip_prefix(query_root_local).ok()?;
        let s = rel.to_string_lossy();
        if s.is_empty() {
            Some(".".to_string())
        } else {
            Some(s.to_string())
        }
    }

    /// Check whether a query-root-relative `file_virtual` is excluded by `exclude_rel`.
    fn is_excluded_virtual(file_virtual: &str, exclude_rel: &str) -> bool {
        if exclude_rel == "." {
            return true;
        }
        if file_virtual == exclude_rel || exclude_rel.is_empty() {
            return file_virtual == exclude_rel;
        }

        file_virtual
            .strip_prefix(exclude_rel)
            .is_some_and(|suffix| suffix.starts_with('/'))
    }

    /// Compute depth of a query-root-relative path.
    fn virtual_depth(file_virtual: &str) -> usize {
        if file_virtual.is_empty() || file_virtual == "." {
            0
        } else {
            file_virtual.split('/').filter(|p| !p.is_empty()).count()
        }
    }

    /// Search local files in-process using Rust crates.
    ///
    /// Without content callbacks the traversal respects ignore files, skips
    /// hidden/binary files, and uses the streaming searcher. Callback scans read
    /// full files, cover hidden/ignored/binary/linked files, and skip internals.
    ///
    /// When `parallel` is set (NAS-backed mounts), directory traversal uses
    /// `WalkBuilder::build_parallel()` with the shared grep concurrency
    /// window instead of the sequential iterator.
    fn grep_via_libs(
        base_path: &Path,
        virtual_path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
        parallel: bool,
        respect_ignore_files: bool,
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
        let local_root = Self::resolve_virtual_path(base_path, virtual_path);
        if !local_root.exists() {
            return Err(Error::NotFound(virtual_path.to_string()));
        }

        if options.node_limit == Some(0) {
            return Ok(GrepResult::new());
        }

        let matcher = Self::grep_line_matcher(pattern, options.case_insensitive)?;

        let callback_mode = !options.content_callbacks.is_empty();
        let mut searcher = None;

        let mut out = GrepResult::new();
        let limit = options.node_limit.unwrap_or(usize::MAX);
        let exclude_rel = options
            .exclude_path
            .and_then(|p| Self::exclude_to_query_root_relative_path(base_path, &local_root, p));

        // Single file: search directly.
        if local_root.is_file() {
            let file_virtual = Self::local_to_query_relative_path(&local_root, &local_root)
                .ok_or_else(|| Error::InvalidPath(virtual_path.to_string()))?;
            if exclude_rel
                .as_deref()
                .is_some_and(|exclude| Self::is_excluded_virtual(&file_virtual, exclude))
                || options
                    .level_limit
                    .is_some_and(|max_depth| Self::virtual_depth(&file_virtual) > max_depth)
            {
                return Ok(out);
            }
            Self::grep_file_via_searcher(
                &mut searcher,
                &matcher,
                &local_root,
                virtual_path,
                file_virtual,
                options,
                if options.files_with_matches {
                    limit.min(1)
                } else {
                    limit
                },
                &mut out,
            )?;
            return Ok(out);
        }

        let max_depth = if options.recursive {
            options.level_limit
        } else {
            Some(options.level_limit.unwrap_or(1).min(1))
        };
        if max_depth == Some(0) || exclude_rel.as_deref() == Some(".") {
            return Ok(out);
        }
        let needs_pruning = max_depth.is_some() || exclude_rel.is_some();
        let excluded = exclude_rel.as_deref().map(|path| local_root.join(path));
        let in_scope = move |path: &Path, depth, is_dir| {
            !max_depth.is_some_and(|max| depth > max || (depth == max && is_dir))
                && !excluded.as_ref().is_some_and(|root| path.starts_with(root))
                && (!callback_mode || !path.file_name().is_some_and(|name| {
                    is_internal_grep_name(&name.to_string_lossy())
                }))
        };
        let walk_error = |error: &ignore::Error| {
            if !callback_mode {
                return None;
            }
            let kind = error.io_error()?.kind();
            let tagged = match error {
                ignore::Error::WithDepth { err, .. } => err.as_ref(),
                other => other,
            };
            let relative = if let ignore::Error::WithPath { path, .. } = tagged {
                let relative = Self::local_to_query_relative_path(&local_root, path);
                // Link resolution can fail before the walker applies its filter.
                if relative.as_deref().is_some_and(|rel| {
                    rel != "." && !in_scope(path, Self::virtual_depth(rel), false)
                }) || (kind == ErrorKind::NotFound && path.is_symlink()) {
                    return None;
                }
                relative
            } else {
                None
            };
            let path = Self::grep_callback_path(virtual_path, relative.as_deref().unwrap_or("."));
            Some(Error::Io(io::Error::new(kind, format!("failed to traverse {path}: {kind}"))))
        };

        // Directory traversal uses ignore::WalkBuilder with explicit search defaults.
        //
        // NOTE: We intentionally do NOT inherit ignore rules from parent directories.
        // In OpenViking, a localfs mount may live under a git repo whose root `.gitignore`
        // ignores the storage directory (e.g. `data/`). Inheriting parent ignore rules would
        // cause grep to return empty results unexpectedly.
        let mut builder = WalkBuilder::new(&local_root);
        let read_ignore_files = respect_ignore_files && !callback_mode;
        builder
            // In ignore crate, hidden(true) means "ignore hidden" (enabled by default).
            // Callback scans retain the pre-callback encryption coverage of hidden,
            // ignored, binary, and symlinked content.
            .hidden(!callback_mode)
            .parents(false)
            .ignore(read_ignore_files)
            .git_ignore(read_ignore_files)
            .git_global(read_ignore_files)
            .git_exclude(read_ignore_files)
            .follow_links(callback_mode);
        if needs_pruning || callback_mode {
            let in_scope = in_scope.clone();
            builder.filter_entry(move |entry| in_scope(
                entry.path(), entry.depth(), entry.file_type().is_some_and(|t| t.is_dir()),
            ));
        }
        // Apply git-related ignore rules even if the target directory isn't inside a git repo.
        builder.require_git(false);

        // Only NAS uses the queued walker, which filters directories before opening them.
        if parallel {
            return Self::grep_dir_queued(
                &mut builder,
                &matcher,
                &local_root,
                virtual_path,
                options,
                limit,
                &walk_error,
            );
        }

        // The serial walker may open a pruned directory, but it skips its descendants.
        let mut walk = builder.build();
        while out.count < limit {
            let Some(dent) = walk.next() else {
                break;
            };

            let dent = match dent {
                Ok(d) => d,
                Err(error) => match walk_error(&error) {
                    Some(error) => return Err(error),
                    None => continue,
                },
            };

            let ft_is_file = dent.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !ft_is_file {
                continue;
            }

            let file_path = dent.path();
            let file_virtual = match Self::local_to_query_relative_path(&local_root, file_path) {
                Some(p) => p,
                None => continue,
            };

            let file_limit = if options.files_with_matches {
                out.count.saturating_add(1).min(limit)
            } else {
                limit
            };
            Self::grep_file_via_searcher(
                &mut searcher,
                &matcher,
                file_path,
                virtual_path,
                file_virtual,
                options,
                file_limit,
                &mut out,
            )?;
        }

        Ok(out)
    }

    /// Requested thread window for the parallel directory walk.
    ///
    /// `max_threads` is the caller's estimate of the work under the query root
    /// (the number of indexed records). It shrinks the walk for small
    /// directories but never below `ignore`'s own default (`min(cores, 12)`),
    /// so an under-estimate does not collapse the worker window. Without an
    /// estimate the full grep concurrency window is used.
    pub(crate) fn grep_walk_threads(max_threads: Option<usize>) -> usize {
        let ignore_default = std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(12);
        max_threads.map_or_else(default_grep_concurrency, |n| {
            n.clamp(ignore_default, default_grep_concurrency())
        })
    }

    /// Each NAS worker discovers and scans files, sharing execution and stop state.
    fn grep_dir_queued(
        builder: &mut WalkBuilder,
        matcher: &RegexMatcher,
        local_root: &Path,
        virtual_root: &str,
        options: GrepOptions<'_>,
        limit: usize,
        walk_error: &(impl Fn(&ignore::Error) -> Option<Error> + Sync),
    ) -> Result<GrepResult> {
        let reservation =
            GrepThreadReservation::acquire(Self::grep_walk_threads(options.max_threads));
        builder.threads(reservation.threads());
        let execution = &GrepExecution::new(limit, options.files_with_matches);
        builder.build_parallel().run(|| {
            let mut searcher = None;
            let matcher = matcher.clone();
            Box::new(move |dent| {
                if execution.stopped() {
                    return WalkState::Quit;
                }
                let dent = match dent {
                    Ok(d) => d,
                    Err(error) => {
                        let Some(error) = walk_error(&error) else {
                            return WalkState::Continue;
                        };
                        execution.fail(error);
                        return WalkState::Quit;
                    }
                };
                if !dent.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }

                let file_path = dent.path().to_path_buf();
                let file_virtual = match Self::local_to_query_relative_path(local_root, &file_path)
                {
                    Some(p) => p,
                    None => return WalkState::Continue,
                };

                if execution.process(|remaining| {
                    let mut local = GrepResult::new();
                    Self::grep_file_via_searcher(
                        &mut searcher,
                        &matcher,
                        &file_path,
                        virtual_root,
                        file_virtual,
                        options,
                        remaining,
                        &mut local,
                    )?;
                    Ok(local.matches)
                }) {
                    WalkState::Continue
                } else {
                    WalkState::Quit
                }
            })
        });
        execution.finish().map(|out| out.result)
    }

    /// Search one file, transforming its full content via callbacks before regex matching.
    fn grep_file_via_searcher(
        searcher: &mut Option<Searcher>,
        matcher: &RegexMatcher,
        file_path: &Path,
        virtual_root: &str,
        file_virtual: String,
        options: GrepOptions<'_>,
        limit: usize,
        result: &mut GrepResult,
    ) -> Result<()> {
        let candidate_file = if is_candidate_scan() {
            let mut open = fs::OpenOptions::new();
            open.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                // Opening a FIFO must not block a candidate worker before fstat.
                open.custom_flags(libc::O_NONBLOCK);
            }
            let Some(file) = read_or_skip(open.open(file_path).map_err(Error::from))? else {
                return Ok(());
            };
            let Some(metadata) = read_or_skip(file.metadata().map_err(Error::from))? else {
                return Ok(());
            };
            if !metadata.is_file() {
                return Ok(());
            }
            Some((file, metadata))
        } else {
            None
        };

        if !options.content_callbacks.is_empty() {
            let name = file_path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
            if is_internal_grep_name(name) {
                return Ok(());
            }
            let remaining = limit.saturating_sub(result.count);
            if remaining == 0 {
                return Ok(());
            }
            let read = match candidate_file {
                Some((mut file, metadata)) => {
                    let mut content = Vec::new();
                    let size = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
                    content
                        .try_reserve_exact(size)
                        .map_err(io::Error::other)
                        .and_then(|()| file.read_to_end(&mut content))
                        .map(|_| content)
                }
                None => fs::read(file_path),
            };
            let Some(content) = read_or_skip(read.map_err(Error::from))? else {
                return Ok(());
            };
            let callback_path = Self::grep_callback_path(virtual_root, &file_virtual);
            let matches = grep_content_bytes(
                matcher,
                &callback_path,
                file_virtual,
                content,
                options.content_callbacks,
                remaining,
                (options.before_context, options.after_context),
            )?;
            result.count += matches.len();
            result.matches.extend(matches);
            return Ok(());
        }
        let (file, metadata) = match candidate_file {
            Some((file, metadata)) => (file, Some(metadata)),
            None => {
                let Ok(file) = fs::File::open(file_path) else {
                    return Ok(());
                };
                (file, None)
            }
        };
        let matches_start = result.matches.len();
        let count_start = result.count;
        let searcher = searcher.get_or_insert_with(|| {
            SearcherBuilder::new()
                .line_number(true)
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .before_context(options.before_context)
                .after_context(options.after_context)
                .build()
        });
        let sink = LocalGrepSink::new(
            file_virtual,
            // Fill the size only if this file produces matches.
            0,
            options.before_context,
            options.after_context,
            limit,
            result,
        );
        // File-level errors are not fatal here.
        let _ = searcher.search_file(matcher, &file, sink);

        if result.matches.len() == matches_start {
            return Ok(());
        }
        let Ok(metadata) = metadata.map_or_else(|| file.metadata(), Ok) else {
            // Preserve the per-file skip behavior without disturbing earlier matches.
            result.matches.truncate(matches_start);
            result.count = count_start;
            return Ok(());
        };
        for matched in &mut result.matches[matches_start..] {
            matched.size = metadata.len();
        }
        Ok(())
    }

    pub(crate) fn grep_line_matcher(pattern: &str, case_insensitive: bool) -> Result<RegexMatcher> {
        let pattern = if case_insensitive {
            format!("(?i){pattern}")
        } else {
            pattern.to_owned()
        };
        RegexMatcher::new_line_matcher(&pattern)
            .map_err(|e| Error::InvalidOperation(format!("Invalid regex pattern: {}", e)))
    }

    pub(crate) fn grep_candidate_path(
        searcher: &mut Option<Searcher>,
        matcher: &RegexMatcher,
        actual: &Path,
        relative: &str,
        options: GrepOptions<'_>,
        limit: usize,
    ) -> Result<Vec<GrepMatch>> {
        let mut result = GrepResult::new();
        Self::grep_file_via_searcher(
            searcher,
            matcher,
            actual,
            relative,
            ".".to_owned(),
            options,
            limit,
            &mut result,
        )?;
        Ok(result.matches)
    }

    /// Build the mount-relative full path passed to grep content callbacks.
    fn grep_callback_path(virtual_root: &str, file_virtual: &str) -> String {
        let root = virtual_root.trim_matches('/');
        if file_virtual == "." {
            return if root.is_empty() { "/".to_string() } else { format!("/{root}") };
        }
        if root.is_empty() { format!("/{file_virtual}") } else { format!("/{root}/{file_virtual}") }
    }

    fn local_to_query_relative_path(query_root: &Path, local: &Path) -> Option<String> {
        let rel = local.strip_prefix(query_root).ok()?;
        let parts = rel
            .components()
            .map(|component| component.as_os_str().to_string_lossy())
            .collect::<Vec<_>>();
        if parts.is_empty() {
            Some(".".to_string())
        } else {
            Some(parts.join("/"))
        }
    }

    /// Build the plugin-root-relative path required by the `GlobEntry.path` contract.
    fn local_glob_entry_path(virtual_root: &str, rel_path: &str) -> String {
        if virtual_root == "/" {
            format!("/{}", rel_path)
        } else {
            format!("{}/{}", virtual_root.trim_end_matches('/'), rel_path)
        }
    }

    fn glob_static_max_depth(pattern: &str) -> Option<usize> {
        let mut depth = 0usize;
        for segment in pattern.split('/') {
            if segment.is_empty() || segment == "." {
                continue;
            }
            if segment == "**" {
                return None;
            }
            depth += 1;
        }
        Some(depth)
    }

    fn effective_glob_max_depth(pattern: &str, level_limit: Option<usize>) -> Option<usize> {
        match (Self::glob_static_max_depth(pattern), level_limit) {
            (Some(pattern_depth), Some(level_depth)) => Some(pattern_depth.min(level_depth)),
            (Some(pattern_depth), None) => Some(pattern_depth),
            (None, Some(level_depth)) => Some(level_depth),
            (None, None) => None,
        }
    }

    /// Implement glob pagination via `ignore::WalkBuilder` without materializing the whole tree.
    ///
    /// Args:
    /// - `base_path`: Absolute local path to the mounted root directory.
    /// - `virtual_path`: Query path inside the plugin mount.
    /// - `pattern`: Standard glob pattern matched against query-root-relative paths.
    /// - `show_hidden`: Whether hidden files should be included.
    /// - `page_size`: Page size, or `None` to return all matches.
    /// - `level_limit`: Maximum traversal depth.
    /// - `continuation_token`: Continuation token returned by the previous page.
    ///
    /// Returns:
    /// - The current `GlobPage`, or an error if the path is missing, not a directory,
    ///   the token is invalid, or traversal fails.
    fn glob_via_walk(
        base_path: &Path,
        virtual_path: &str,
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

        let query_root = Self::resolve_virtual_path(base_path, virtual_path);
        if !query_root.exists() {
            return Err(Error::NotFound(virtual_path.to_string()));
        }
        if !query_root.is_dir() {
            return Err(Error::NotADirectory(virtual_path.to_string()));
        }

        let start = decode_offset_token(
            continuation_token.as_deref(),
            virtual_path,
            pattern,
            show_hidden,
            level_limit,
        )?;
        let limit = page_size.unwrap_or(usize::MAX);
        let mut builder = WalkBuilder::new(&query_root);
        builder
            .hidden(false)
            .parents(false)
            .ignore(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .sort_by_file_path(|left, right| left.cmp(right));
        if let Some(max_depth) = Self::effective_glob_max_depth(pattern, level_limit) {
            builder.max_depth(Some(max_depth));
        }

        let mut walker = builder.build();
        let mut raw_seen = 0usize;
        let mut entries = Vec::new();
        let mut next_offset = None;

        while let Some(dent) = walker.next() {
            if entries.len() >= limit {
                next_offset = Some(raw_seen);
                break;
            }

            let dent =
                dent.map_err(|e| Error::plugin(format!("failed to walk directory: {}", e)))?;
            raw_seen += 1;

            if raw_seen <= start {
                continue;
            }

            let rel_path = Self::local_to_query_relative_path(&query_root, dent.path())
                .ok_or_else(|| Error::InvalidPath(dent.path().display().to_string()))?;
            if rel_path == "." {
                continue;
            }

            let name = dent.file_name().to_string_lossy().to_string();
            let is_dir = dent
                .file_type()
                .map(|file_type| file_type.is_dir())
                .unwrap_or_else(|| dent.path().is_dir());

            if !show_hidden && !is_dir && name.starts_with('.') {
                continue;
            }
            if !matcher.is_match(&rel_path) {
                continue;
            }

            entries.push(GlobEntry {
                path: Self::local_glob_entry_path(virtual_path, &rel_path),
                rel_path,
                name,
                is_dir,
            });
        }

        let next_token = next_offset.filter(|_| page_size.is_some()).map(|offset| {
            encode_offset_token(offset, virtual_path, pattern, show_hidden, level_limit)
        });

        Ok(GlobPage {
            entries,
            next_token,
        })
    }

    fn resolve_virtual_path(base_path: &Path, path: &str) -> PathBuf {
        let relative = path.strip_prefix('/').unwrap_or(path);
        if relative.is_empty() {
            base_path.to_path_buf()
        } else {
            base_path.join(relative)
        }
    }
}

/// Write bytes to a resolved local path; executed on a blocking worker.
fn write_local_file(
    local_path: &Path,
    path: &str,
    data: &[u8],
    offset: u64,
    flags: WriteFlag,
) -> Result<u64> {
    // Check if it's a directory
    if local_path.exists() && local_path.is_dir() {
        return Err(Error::plugin(format!("is a directory: {}", path)));
    }

    // Check if parent directory exists
    if let Some(parent) = local_path.parent() {
        if !parent.exists() {
            return Err(Error::NotFound(parent.to_string_lossy().to_string()));
        }
    }

    let mut options = fs::OpenOptions::new();
    match flags {
        WriteFlag::Create => {
            options.write(true).create(true).truncate(true);
        }
        WriteFlag::CreateNew => {
            options.write(true).create_new(true);
        }
        WriteFlag::Append => {
            options.append(true);
        }
        WriteFlag::Truncate => {
            options.write(true).truncate(true);
        }
        WriteFlag::None => {
            options.write(true);
        }
    }
    let mut file = options.open(local_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::NotFound(path.to_string())
        } else if e.kind() == std::io::ErrorKind::AlreadyExists {
            Error::AlreadyExists(path.to_string())
        } else {
            Error::plugin(format!("failed to open file: {}", e))
        }
    })?;

    use std::io::{Seek, SeekFrom, Write};
    if matches!(flags, WriteFlag::None) && offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| Error::plugin(format!("failed to seek: {}", e)))?;
    }
    file.write_all(data)
        .map_err(|e| Error::plugin(format!("failed to write: {}", e)))?;
    Ok(data.len() as u64)
}

#[async_trait]
impl FileSystem for LocalFileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_metadata_io(move || {
            // Check if file already exists
            if local_path.exists() {
                return Err(Error::AlreadyExists(path.clone()));
            }

            // Check if parent directory exists
            if let Some(parent) = local_path.parent() {
                if !parent.exists() {
                    return Err(Error::NotFound(parent.to_string_lossy().to_string()));
                }
            }

            // Create empty file
            fs::File::create(&local_path)
                .map_err(|e| Error::plugin(format!("failed to create file: {}", e)))?;

            Ok(())
        })
        .await
    }

    async fn mkdir(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_metadata_io(move || {
            // Check if directory already exists
            if local_path.exists() {
                return Err(Error::AlreadyExists(path.clone()));
            }

            // Check if parent directory exists
            if let Some(parent) = local_path.parent() {
                if !parent.exists() {
                    return Err(Error::NotFound(parent.to_string_lossy().to_string()));
                }
            }

            match fs::create_dir(&local_path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                    Err(Error::AlreadyExists(path.clone()))
                }
                Err(e) => Err(Error::plugin(format!("failed to create directory: {}", e))),
            }
        })
        .await
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_metadata_io(move || {
            let map_remove_error = |error: io::Error| match error.kind() {
                ErrorKind::NotFound => Error::NotFound(path.clone()),
                ErrorKind::NotADirectory => Error::NotADirectory(path.clone()),
                ErrorKind::DirectoryNotEmpty => Error::DirectoryNotEmpty(path.clone()),
                _ => Error::plugin(format!("failed to remove: {}", error)),
            };
            let file_type = fs::symlink_metadata(&local_path)
                .map_err(map_remove_error)?
                .file_type();
            let is_dir = file_type.is_dir();
            #[cfg(windows)]
            let is_dir = {
                use std::os::windows::fs::FileTypeExt;
                is_dir || file_type.is_symlink_dir()
            };

            // The entry can disappear after the metadata lookup. Keep the deletion's
            // original error so callers can distinguish a missing entry from bad paths.
            if is_dir {
                // POSIX permits EEXIST as well as ENOTEMPTY for a non-empty directory.
                fs::remove_dir(&local_path).map_err(|error| match error.kind() {
                    ErrorKind::AlreadyExists => Error::DirectoryNotEmpty(path.clone()),
                    _ => map_remove_error(error),
                })
            } else {
                fs::remove_file(&local_path).map_err(map_remove_error)
            }
        })
        .await
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_metadata_io(move || {
            // Check if exists
            if !local_path.exists() {
                return Err(Error::NotFound(path));
            }

            // Remove recursively
            fs::remove_dir_all(&local_path)
                .map_err(|e| Error::plugin(format!("failed to remove: {}", e)))?;

            Ok(())
        })
        .await
    }

    /// Read bytes for path, offset and size; return legacy filesystem errors on failure.
    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_data_io(move || {
            let data = if offset == 0 && size == 0 {
                fs::read(&local_path)
            } else {
                Self::read_file_range(&local_path, offset, size)
            };

            data.map_err(|error| Self::map_read_error(&local_path, &path, error))
        })
        .await
    }

    /// Read bytes into an owned `Bytes` buffer without copying the payload.
    async fn read_bytes(&self, path: &str, offset: u64, size: u64) -> Result<bytes::Bytes> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_data_io(move || {
            let data = if offset == 0 && size == 0 {
                fs::read(&local_path)
            } else {
                Self::read_file_range(&local_path, offset, size)
            };

            data.map(bytes::Bytes::from)
                .map_err(|error| Self::map_read_error(&local_path, &path, error))
        })
        .await
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();
        let data = data.to_vec();

        Self::run_data_io(move || write_local_file(&local_path, &path, &data, offset, flags)).await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_data_io(move || write_local_file(&local_path, &path, &data, offset, flags)).await
    }

    /// Atomically replace a local file when its current content exactly matches `expected`.
    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let local_path = self.resolve_path(path)?;
        let expected = expected.to_vec();
        let new_data = new_data.to_vec();
        Self::run_metadata_io(move || {
            Self::compare_and_write_locked(local_path, expected, new_data)
        })
        .await
    }

    /// Atomically remove a local file when its current content exactly matches `expected`.
    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let local_path = self.resolve_path(path)?;
        let expected = expected.to_vec();
        Self::run_metadata_io(move || Self::compare_and_remove_locked(local_path, expected)).await
    }

    /// List `path` entries with `offset`, `limit`, `sort_by`, and `sort_order`.
    /// Returns file information or an error if the directory cannot be read.
    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<crate::core::ListSortBy>,
        sort_order: Option<crate::core::SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();
        let parallel_metadata = self.parallel_stat;

        let listing = Self::run_metadata_io(move || {
            let entries = Self::open_dir_entries(&local_path, &path)?;
            if parallel_metadata && entries.len() > SERIAL_METADATA_THRESHOLD {
                return Ok(DirectoryListing::Pending(entries));
            }

            let mut files = Vec::new();
            for entry in entries {
                let entry =
                    entry.map_err(|e| Error::plugin(format!("failed to read entry: {}", e)))?;
                if let Some(info) = Self::read_entry_info(entry)? {
                    files.push(info);
                }
            }

            Ok(DirectoryListing::Ready(files))
        })
        .await?;
        let entries = match listing {
            DirectoryListing::Ready(files) => files,
            DirectoryListing::Pending(entries) => {
                let mut source = entries.into_iter();
                let mut chunks: Vec<Vec<_>> = Vec::new();
                loop {
                    let chunk: Vec<_> = source.by_ref().take(METADATA_CHUNK_SIZE).collect();
                    if chunk.is_empty() {
                        break;
                    }
                    chunks.push(chunk);
                }
                let window = chunks.len().min(default_grep_concurrency());
                futures::stream::iter(chunks)
                    .map(|chunk| async move {
                        Self::run_metadata_io(move || {
                            let mut files = Vec::with_capacity(chunk.len());
                            for entry in chunk {
                                let entry = entry.map_err(|e| {
                                    Error::plugin(format!("failed to read entry: {}", e))
                                })?;
                                if let Some(info) = Self::read_entry_info(entry)? {
                                    files.push(info);
                                }
                            }
                            Ok(files)
                        })
                        .await
                    })
                    .buffered(window)
                    .try_collect::<Vec<_>>().await?
                    .into_iter().flatten().collect()
            }
        };
        Ok(crate::core::filesystem::apply_read_dir_options(
            entries, offset, limit, sort_by, sort_order,
        ))
    }

    /// List internal directory entries without reading full metadata for regular files.
    async fn read_internal_dir(&self, path: &str) -> Result<Vec<FileInfo>> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();
        Self::run_metadata_io(move || {
            let entries = Self::open_dir_entries(&local_path, &path)?;
            let mut files = Vec::with_capacity(entries.len());
            for entry in entries {
                let entry =
                    entry.map_err(|e| Error::plugin(format!("failed to read entry: {}", e)))?;
                if let Some(info) = Self::read_internal_entry_info(entry)? {
                    files.push(info);
                }
            }
            Ok(files)
        })
        .await
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();
        // Task-local context is not inherited by spawn_blocking.
        let refresh = FsContextView::current().refresh();

        Self::run_metadata_io(move || {
            // Get file metadata
            let metadata = if refresh && !cfg!(windows) {
                // Inspect the read-only handle; it closes automatically on drop.
                fs::File::open(&local_path).and_then(|file| file.metadata())
            } else {
                fs::metadata(&local_path)
            }
            .map_err(|_| Error::NotFound(path.clone()))?;

            let name = Path::new(&path)
                .file_name()
                .unwrap_or(path.as_ref())
                .to_string_lossy()
                .to_string();
            let mode = if metadata.is_dir() { 0o755 } else { 0o644 };
            let mod_time = metadata
                .modified()
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);

            Ok(FileInfo::new(
                name,
                metadata.len(),
                mode,
                mod_time,
                metadata.is_dir(),
            ))
        })
        .await
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let old_local = self.resolve_path(old_path)?;
        let new_local = self.resolve_path(new_path)?;
        let old_path = old_path.to_string();

        Self::run_metadata_io(move || {
            // Check if old path exists
            if !old_local.exists() {
                return Err(Error::NotFound(old_path));
            }

            // Check if new path parent directory exists
            if let Some(parent) = new_local.parent() {
                if !parent.exists() {
                    return Err(Error::NotFound(parent.to_string_lossy().to_string()));
                }
            }

            // Rename/move
            fs::rename(&old_local, &new_local)
                .map_err(|e| Error::plugin(format!("failed to rename: {}", e)))?;

            Ok(())
        })
        .await
    }

    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        let src_local = self.resolve_path(src_path)?;
        let dst_local = self.resolve_path(dst_path)?;
        let src_path = src_path.to_string();
        let dst_path = dst_path.to_string();

        Self::run_metadata_io(move || {
            if !src_local.exists() {
                return Err(Error::NotFound(src_path));
            }

            if src_local.is_dir() {
                return Err(Error::invalid_operation(
                    "replace only supports files in localfs",
                ));
            }

            if dst_local.is_dir() {
                return Err(Error::IsADirectory(dst_path));
            }

            if let Some(parent) = dst_local.parent() {
                if !parent.exists() {
                    return Err(Error::NotFound(parent.to_string_lossy().to_string()));
                }
            }

            // Keep replace semantics explicit instead of inheriting rename behavior:
            // encrypted publish needs an overwrite-on-destination move.
            #[cfg(windows)]
            {
                use std::ffi::OsStr;
                use std::io;
                use std::os::windows::ffi::OsStrExt;

                type BOOL = i32;
                type DWORD = u32;
                type LPCWSTR = *const u16;

                const MOVEFILE_REPLACE_EXISTING: DWORD = 0x1;
                const MOVEFILE_WRITE_THROUGH: DWORD = 0x8;

                unsafe extern "system" {
                    fn MoveFileExW(
                        lpExistingFileName: LPCWSTR,
                        lpNewFileName: LPCWSTR,
                        dwFlags: DWORD,
                    ) -> BOOL;
                }

                let src_wide: Vec<u16> = OsStr::new(src_local.as_os_str())
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let dst_wide: Vec<u16> = OsStr::new(dst_local.as_os_str())
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();

                let replaced = unsafe {
                    MoveFileExW(
                        src_wide.as_ptr(),
                        dst_wide.as_ptr(),
                        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                    )
                };
                if replaced == 0 {
                    return Err(Error::plugin(format!(
                        "failed to replace: {}",
                        io::Error::last_os_error()
                    )));
                }
            }

            #[cfg(not(windows))]
            {
                fs::rename(&src_local, &dst_local)
                    .map_err(|e| Error::plugin(format!("failed to replace: {}", e)))?;
            }

            Ok(())
        })
        .await
    }

    async fn chmod(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_metadata_io(move || {
            // Check if exists
            if !local_path.exists() {
                return Err(Error::NotFound(path));
            }

            // Note: chmod is not fully implemented on all platforms
            // For now, just return success
            Ok(())
        })
        .await
    }

    async fn ensure_parent_dirs(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = self.resolve_path(path)?;

        // Get parent directory
        if let Some(parent) = local_path.parent() {
            let parent = parent.to_path_buf();
            // Create all parent directories if they don't exist
            Self::run_metadata_io(move || {
                fs::create_dir_all(&parent).map_err(|e| {
                    Error::plugin(format!("failed to create parent directories: {}", e))
                })
            })
            .await?;
        }

        Ok(())
    }

    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        // Fast-path: requesting 0 matches should return immediately without touching disk or spawning processes.
        if options.node_limit == Some(0) {
            return Ok(GrepResult::new());
        }

        let local_path = self.resolve_path(path)?;
        let candidate_scan = is_candidate_scan();
        let matcher = if candidate_scan {
            Some(match candidate_matcher(pattern, options.case_insensitive) {
                Some(matcher) => matcher,
                None => Self::grep_line_matcher(pattern, options.case_insensitive)?,
            })
        } else {
            None
        };
        let pattern_owned = pattern.to_string();
        let path_owned = path.to_string();
        let base_path = self.base_path.clone();
        let exclude_owned = options.exclude_path.map(str::to_string);
        let recursive = options.recursive;
        let case_insensitive = options.case_insensitive;
        let node_limit = options.node_limit;
        let level_limit = options.level_limit;
        let before_context = options.before_context;
        let after_context = options.after_context;
        let max_threads = options.max_threads;
        let callbacks = options.content_callbacks.to_vec();
        let files_with_matches = options.files_with_matches;

        // Directory walking and file reads are blocking I/O.
        let parallel_grep = self.parallel_grep_enabled();
        let respect_ignore_files = self.grep_respect_ignore_files;
        Self::run_data_io(move || {
            if !candidate_scan && !local_path.exists() {
                return Err(Error::NotFound(path_owned.clone()));
            }
            let options = GrepOptions {
                recursive,
                case_insensitive,
                exclude_path: exclude_owned.as_deref(),
                files_with_matches,
                before_context,
                after_context,
                node_limit,
                level_limit,
                max_threads,
                content_callbacks: &callbacks,
            };
            CANDIDATE_SCAN.sync_scope(candidate_scan, || {
                if let Some(matcher) = matcher {
                    let matches = Self::grep_candidate_path(
                        &mut None,
                        &matcher,
                        &local_path,
                        &path_owned,
                        options,
                        node_limit.unwrap_or(usize::MAX),
                    )?;
                    return Ok(GrepResult {
                        count: matches.len(),
                        matches,
                    });
                }
                LocalFileSystem::grep_via_libs(
                    base_path.as_path(),
                    &path_owned,
                    &pattern_owned,
                    options,
                    parallel_grep,
                    respect_ignore_files,
                )
            })
        })
        .await
    }

    /// Return one glob page in local stable DFS order without building the full directory tree first.
    ///
    /// Args:
    /// - `path`: Query directory path inside the plugin mount.
    /// - `pattern`: Glob pattern.
    /// - `show_hidden`: Whether hidden files should be included.
    /// - `page_size`: Page size, or `None` to return all matches.
    /// - `level_limit`: Maximum traversal depth.
    /// - `continuation_token`: Token returned by the previous page.
    ///
    /// Returns:
    /// - The current `GlobPage`, or an error if arguments are invalid or traversal fails.
    async fn glob_directory(
        &self,
        path: &str,
        pattern: &str,
        show_hidden: bool,
        page_size: Option<usize>,
        level_limit: Option<usize>,
        continuation_token: Option<String>,
    ) -> Result<GlobPage> {
        // Use the same guard as every other op: `validate_virtual_path` alone lets an
        // absolute remainder (e.g. `//etc` from a `//`-double-slash mount path) through,
        // and `glob_via_walk`'s `resolve_virtual_path` would then join it over the base.
        // `resolve_path` adds the is_absolute check; discard the PathBuf, keep the guard.
        self.resolve_path(path)?;
        let base_path = self.base_path.clone();
        let path_owned = path.to_string();
        let pattern_owned = pattern.to_string();

        Self::run_data_io(move || {
            LocalFileSystem::glob_via_walk(
                base_path.as_path(),
                &path_owned,
                &pattern_owned,
                show_hidden,
                page_size,
                level_limit,
                continuation_token,
            )
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{ConfigValue, FileSystem, MountableFS};
    use std::collections::HashMap;
    use std::path::Path;
    use tempfile::TempDir;

    /// Create a LocalFS fixture.
    fn localfs() -> (TempDir, LocalFileSystem) {
        let dir = TempDir::new().unwrap();
        let fs = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        (dir, fs)
    }

    /// Write a test file, creating parent directories when needed.
    fn write_file(root: &Path, path: &str, content: &str) {
        let path = root.join(path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    #[tokio::test]
    async fn test_remove_preserves_file_and_directory_errors() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "file", "content");

        #[cfg(unix)]
        assert!(matches!(
            fs.remove("/file/child").await,
            Err(Error::NotADirectory(_))
        ));
        fs.remove("/file").await.unwrap();
        assert!(matches!(fs.remove("/file").await, Err(Error::NotFound(_))));

        fs::create_dir(dir.path().join("nonempty")).unwrap();
        write_file(dir.path(), "nonempty/child", "keep");
        assert!(matches!(
            fs.remove("/nonempty").await,
            Err(Error::DirectoryNotEmpty(_))
        ));
        assert!(dir.path().join("nonempty/child").exists());
        fs.remove("/nonempty/child").await.unwrap();
        fs.remove("/nonempty").await.unwrap();
        assert!(matches!(
            fs.remove("/nonempty").await,
            Err(Error::NotFound(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn test_remove_handles_concurrent_deletion() {
        let (dir, fs) = localfs();
        for _ in 0..8 {
            write_file(dir.path(), "race", "content");
            let barrier = std::sync::Barrier::new(2);
            let results = std::thread::scope(|scope| {
                let remove = || {
                    barrier.wait();
                    futures::executor::block_on(fs.remove("/race"))
                };
                let first = scope.spawn(remove);
                let second = scope.spawn(remove);
                [first.join().unwrap(), second.join().unwrap()]
            });
            assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
            assert_eq!(
                results
                    .iter()
                    .filter(|result| matches!(result, Err(Error::NotFound(_))))
                    .count(),
                1
            );
            assert!(!dir.path().join("race").exists());
        }
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn test_remove_symlinks_preserves_target() {
        let (dir, fs) = localfs();
        fs::create_dir(dir.path().join("target")).unwrap();
        write_file(dir.path(), "target/file", "keep");
        #[cfg(unix)]
        let link = |target, path| std::os::unix::fs::symlink(target, path);
        #[cfg(windows)]
        let link = |target, path| std::os::windows::fs::symlink_dir(target, path);
        if let Err(error) = link("target", dir.path().join("link")) {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                eprintln!("Skipping symlink test: Windows symlink privilege is unavailable");
                return;
            }
            panic!("failed to create symlink: {error}");
        }
        fs.remove("/link").await.unwrap();
        assert_eq!(fs::read(dir.path().join("target/file")).unwrap(), b"keep");
        link("missing", dir.path().join("broken")).unwrap();
        fs.remove("/broken").await.unwrap();
        assert_eq!(
            fs::symlink_metadata(dir.path().join("broken"))
                .unwrap_err()
                .kind(),
            ErrorKind::NotFound
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("target/file", dir.path().join("file-link")).unwrap();
            fs.remove("/file-link").await.unwrap();
            assert_eq!(fs::read(dir.path().join("target/file")).unwrap(), b"keep");
        }
    }

    #[tokio::test]
    async fn test_stat_refresh_supports_directories_and_files() {
        use crate::core::context::{FsContextInner, FS_CTX};

        let (dir, fs) = localfs();
        for refresh in [false, true] {
            write_file(dir.path(), "directory/file", "content");
            let ctx = Arc::new(FsContextInner::new("tenant").with_refresh(refresh));
            FS_CTX
                .scope(ctx, async {
                    assert!(fs.stat("/directory").await.unwrap().is_dir);
                    let file = fs.stat("/directory/file").await.unwrap();
                    assert!(!file.is_dir);
                    assert_eq!(file.size, 7);
                    std::fs::remove_file(dir.path().join("directory/file")).unwrap();
                    assert!(matches!(
                        fs.stat("/directory/file").await,
                        Err(Error::NotFound(_))
                    ));
                })
                .await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_stat_refresh_open_failure_preserves_stat_error_mapping() {
        use crate::core::context::{FsContextInner, FS_CTX};
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;

        let (dir, fs) = localfs();
        write_file(dir.path(), "file", "content");
        std::fs::set_permissions(dir.path().join("file"), fs::Permissions::from_mode(0)).unwrap();
        // Privileged users may still open mode-000 files.
        if fs::File::open(dir.path().join("file")).is_ok() {
            return;
        }
        assert_eq!(fs.stat("/file").await.unwrap().size, 7);
        let bypass = Arc::new(FsContextInner::new("tenant").with_bypass_cache(true));
        assert_eq!(
            FS_CTX.scope(bypass, fs.stat("/file")).await.unwrap().size,
            7
        );
        let refresh = Arc::new(FsContextInner::new("tenant").with_refresh(true));
        assert!(matches!(
            FS_CTX.scope(refresh, fs.stat("/file")).await,
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn test_open_file_identity_matches_only_the_current_path_entry() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), "first.txt", "same content");
        write_file(dir.path(), "second.txt", "same content");

        let first_path = dir.path().join("first.txt");
        let first_file = std::fs::File::open(&first_path).unwrap();

        assert!(LocalFileSystem::open_file_matches_path(&first_file, &first_path).unwrap());
        assert!(!LocalFileSystem::open_file_matches_path(
            &first_file,
            &dir.path().join("second.txt")
        )
        .unwrap());
        assert!(!LocalFileSystem::open_file_matches_path(
            &first_file,
            &dir.path().join("missing.txt")
        )
        .unwrap());
    }

    /// Verify listing results in both modes, path errors, and removed entries.
    #[tokio::test]
    async fn test_listing_skips_entry_removed_after_readdir() {
        for (stat, grep, count) in
            [(false, false), (false, true), (true, false), (true, true)]
                .into_iter()
                .flat_map(|(stat, grep)| {
                    [0, 1, 4, 5, 8, 17, 65].map(|count| (stat, grep, count))
                })
        {
            let (dir, fs) = localfs();
            let fs = fs.with_parallel_grep(grep).with_parallel_stat(stat);
            for index in (0..count).rev() {
                if index == 0 {
                    std::fs::create_dir(dir.path().join("directory")).unwrap();
                } else {
                    write_file(dir.path(), &format!("file-{index:03}"), "data");
                }
            }
            let entries = fs.read_dir("/", None, None, None, None).await.unwrap();
            assert_eq!(entries.len(), count);
            for (index, entry) in entries.iter().enumerate() {
                assert_eq!(entry.is_dir, index == 0);
                let name = if index == 0 { "directory".to_string() } else { format!("file-{index:03}") };
                assert_eq!(entry.name, name);
                assert_eq!(entry.mode, if index == 0 { 0o755 } else { 0o644 });
                if index > 0 {
                    assert_eq!(entry.size, 4);
                }
            }
            let page = fs.read_dir("/", Some(1), Some(2), None, None).await.unwrap();
            assert_eq!(
                page.iter().map(|entry| &entry.name).collect::<Vec<_>>(),
                entries.iter().skip(1).take(2).map(|entry| &entry.name).collect::<Vec<_>>(),
            );
        }
        let (dir, fs) = localfs();
        write_file(dir.path(), ".path.ovlock", "lock");
        let entry = fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap();
        fs::remove_file(entry.path()).unwrap();

        assert!(LocalFileSystem::read_entry_metadata(&entry)
            .unwrap()
            .is_none());
        assert!(matches!(
            fs.read_dir("/missing", None, None, None, None).await,
            Err(Error::NotFound(path)) if path == "/missing"
        ));
        write_file(dir.path(), "file", "content");
        assert!(matches!(fs.read("/file/.path.ovlock", 0, 0).await, Err(Error::NotFound(_))));
        assert!(matches!(
            fs.read_dir("/file", None, None, None, None).await,
            Err(Error::NotADirectory(path)) if path == "/file"
        ));
    }

    /// Verify directory and file symlinks in a listing have the same types as stat.
    #[cfg(unix)]
    #[tokio::test]
    async fn test_listing_symlink_types_match_stat() {
        let (dir, fs) = localfs();
        std::fs::create_dir(dir.path().join("target")).unwrap();
        write_file(dir.path(), "file", "content");
        std::os::unix::fs::symlink("target", dir.path().join("dir-link")).unwrap();
        std::os::unix::fs::symlink("file", dir.path().join("file-link")).unwrap();
        std::os::unix::fs::symlink("missing", dir.path().join("broken-link")).unwrap();
        let entries = fs.read_dir("/", None, None, None, None).await.unwrap();
        assert_eq!(entries.len(), 4);
        for (name, is_dir) in [("dir-link", true), ("file-link", false)] {
            assert_eq!(fs.stat(&format!("/{name}")).await.unwrap().is_dir, is_dir);
            assert_eq!(entries.iter().find(|entry| entry.name == name).unwrap().is_dir, is_dir);
        }
    }

    #[tokio::test]
    async fn test_read_internal_dir_uses_entry_types_without_losing_symlink_semantics() {
        let (dir, fs) = localfs();
        std::fs::create_dir(dir.path().join("subdir")).unwrap();
        write_file(dir.path(), "file", "content");
        write_file(dir.path(), ".hidden", "content");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("subdir", dir.path().join("dir-link")).unwrap();
            std::os::unix::fs::symlink("file", dir.path().join("file-link")).unwrap();
            std::os::unix::fs::symlink("missing", dir.path().join("broken-link")).unwrap();
        }
        let entries = fs.read_internal_dir("/").await.unwrap();
        let by_name: HashMap<_, _> = entries.into_iter().map(|entry| (entry.name.clone(), entry)).collect();
        assert!(by_name["subdir"].is_dir);
        assert!(!by_name["file"].is_dir);
        assert!(by_name.contains_key(".hidden"));
        assert_eq!(by_name["subdir"].size, 0);
        assert_eq!(by_name["file"].size, 0);
        #[cfg(unix)]
        {
            assert!(by_name["dir-link"].is_dir);
            assert!(!by_name["file-link"].is_dir);
            assert!(!by_name.contains_key("broken-link"));
        }
        assert!(matches!(
            fs.read_internal_dir("/missing").await,
            Err(Error::NotFound(path)) if path == "/missing"
        ));
        assert!(matches!(
            fs.read_internal_dir("/file").await,
            Err(Error::NotADirectory(path)) if path == "/file"
        ));
    }

    #[tokio::test]
    async fn test_localfs_read_range() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "file", "0123456789");
        write_file(dir.path(), "empty", "");

        let cases: &[(u64, u64, &[u8])] = &[
            (3, 4, b"3456"),
            (8, 5, b"89"),
            (4, 0, b"456789"),
            (0, 0, b"0123456789"),
            (10, 1, b""),
            (11, 0, b""),
            (u64::MAX, 1, b""),
            (u64::MAX, 0, b""),
            (3, u64::MAX, b"3456789"),
        ];
        for &(offset, size, expected) in cases {
            assert_eq!(
                fs.read("/file", offset, size).await.unwrap(),
                expected,
                "offset={offset}, size={size}"
            );
            assert_eq!(
                fs.read_bytes("/file", offset, size).await.unwrap().as_ref(),
                expected,
                "read_bytes offset={offset}, size={size}"
            );
        }

        assert!(fs.read("/empty", 0, 0).await.unwrap().is_empty());
        assert!(fs.read("/empty", 0, 1).await.unwrap().is_empty());
        assert!(fs.read("/empty", 1, 1).await.unwrap().is_empty());

        let err = fs.read("/missing", 0, 1).await.unwrap_err();
        assert!(matches!(err, Error::NotFound(path) if path == "/missing"));
        let err = fs.read("/", 0, 1).await.unwrap_err();
        assert!(matches!(err, Error::Plugin(_)));
    }

    #[tokio::test]
    async fn test_localfs_read_small_range() {
        use std::io::{Seek, SeekFrom, Write};

        let (dir, fs) = localfs();
        let name = "localfs-range-probe.bin";
        let offset = 16 * 1024 * 1024;
        let expected = [0xa5; 4096];
        let mut file = std::fs::File::create(dir.path().join(name)).unwrap();
        file.set_len(32 * 1024 * 1024).unwrap();
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.write_all(&expected).unwrap();
        drop(file);

        assert_eq!(
            fs.read(&format!("/{name}"), offset, expected.len() as u64)
                .await
                .unwrap(),
            expected
        );
    }

    #[tokio::test]
    async fn test_localfs_rejects_parent_path_components() {
        let dir = TempDir::new().unwrap();
        let mount = dir.path().join("mount");
        std::fs::create_dir(&mount).unwrap();
        write_file(dir.path(), "secret.txt", "secret");
        let fs = LocalFileSystem::new(mount.to_str().unwrap()).unwrap();

        let err = fs.read("/../secret.txt", 0, 0).await.unwrap_err();
        assert!(matches!(err, Error::InvalidPath(_)));
    }

    #[tokio::test]
    async fn test_localfs_mount_preserves_path_errors() {
        let dir = TempDir::new().unwrap();
        let mount = dir.path().join("mount");
        std::fs::create_dir(&mount).unwrap();
        write_file(dir.path(), "secret.txt", "secret");
        write_file(&mount, "note.md", "note");

        let fs = MountableFS::new();
        fs.register_plugin(LocalFSPlugin::new()).await;
        let params = HashMap::from([(
            "local_dir".to_string(),
            ConfigValue::String(mount.to_string_lossy().into_owned()),
        )]);
        fs.mount(PluginConfig::single_backend("localfs", "/local", params))
            .await
            .unwrap();

        let escape_path = format!("/local/{}", dir.path().join("secret.txt").display());
        let err = fs.read(&escape_path, 0, 0).await.unwrap_err();
        assert!(matches!(err, Error::InvalidPath(_)));

        let err = fs.read_internal_dir("/local/note.md").await.unwrap_err();
        assert!(matches!(err, Error::NotADirectory(_)));
    }

    #[tokio::test]
    async fn test_localfs_glob_mount_rejects_absolute_remainder() {
        let dir = TempDir::new().unwrap();
        let mount = dir.path().join("mount");
        std::fs::create_dir(&mount).unwrap();
        write_file(dir.path(), "secret.txt", "secret");

        let fs = MountableFS::new();
        fs.register_plugin(LocalFSPlugin::new()).await;
        let params = HashMap::from([(
            "local_dir".to_string(),
            ConfigValue::String(mount.to_string_lossy().into_owned()),
        )]);
        fs.mount(PluginConfig::single_backend("localfs", "/local", params))
            .await
            .unwrap();

        // `/local/<abs dir>` -> remainder `//<abs dir>` would otherwise join over the mount
        // base and let glob list a host directory outside the mount.
        let escape_path = format!("/local/{}", dir.path().display());
        let err = fs
            .glob_directory(&escape_path, "**/*", false, None, None, None)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::InvalidPath(_)));
    }

    #[tokio::test]
    async fn test_localfs_write_honors_flags() {
        let (_dir, fs) = localfs();
        fs.write("/file", b"old", 0, WriteFlag::Create)
            .await
            .unwrap();
        fs.write("/file", b"new", 0, WriteFlag::Append)
            .await
            .unwrap();
        assert_eq!(fs.read("/file", 0, 0).await.unwrap(), b"oldnew");

        for flag in [WriteFlag::Append, WriteFlag::Truncate, WriteFlag::None] {
            let err = fs.write("/missing", b"data", 0, flag).await.unwrap_err();
            assert!(matches!(err, Error::NotFound(_)));
        }
    }

    #[test]
    fn test_localfs_maps_would_block_lock_errors() {
        let err = LocalFileSystem::map_lock_error(
            "compare_and_remove",
            "failed to lock for compare_and_remove: lock would block",
        );
        assert!(matches!(err, Error::WouldBlock(_)));
    }

    #[tokio::test]
    async fn test_localfs_grep_respects_gitignore_and_hidden() {
        let (dir, fs) = localfs();
        write_file(dir.path(), ".gitignore", "ignored.txt\n");
        write_file(dir.path(), "a.txt", "hello\n");
        write_file(dir.path(), "ignored.txt", "hello\n");
        std::fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        write_file(dir.path(), ".hidden/secret.txt", "hello\n");

        let result = fs
            .grep(
                "/",
                "hello",
                GrepOptions {
                    recursive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(result.count, 1);
        assert_eq!(result.matches[0].file, "a.txt");
    }

    #[tokio::test]
    async fn test_localfs_grep_ignore_switch_preserves_other_filters() {
        let dir = TempDir::new().unwrap();
        for (name, content) in [
            (".ignore", "ignored.txt\n"),
            (".gitignore", "gitignored.txt\n"),
            (".git/info/exclude", "gitexcluded.txt\n"),
            ("sub/.gitignore", "child.txt\n"),
            ("a.txt", "hit\n"),
            ("ignored.txt", "hit\n"),
            ("gitignored.txt", "hit\n"),
            ("gitexcluded.txt", "hit\n"),
            ("sub/child.txt", "hit\n"),
            ("sub/visible.txt", "hit\n"),
            (".hidden/secret.txt", "hit\n"),
            ("omit/skip.txt", "hit\n"),
            ("deep/nested/too_deep.txt", "hit\n"),
        ] {
            write_file(dir.path(), name, content);
        }

        for parallel in [false, true] {
            for respect_ignore_files in [false, true] {
                let fs = LocalFileSystem::new(dir.path().to_str().unwrap())
                    .unwrap()
                    .with_parallel_grep(parallel)
                    .with_grep_respect_ignore_files(respect_ignore_files);
                let result = fs
                    .grep(
                        "/",
                        "hit",
                        GrepOptions {
                            recursive: true,
                            level_limit: Some(2),
                            exclude_path: Some("/omit"),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                let mut files: Vec<_> = result.matches.into_iter().map(|m| m.file).collect();
                files.sort();
                let expected = if respect_ignore_files {
                    vec!["a.txt", "sub/visible.txt"]
                } else {
                    vec![
                        "a.txt",
                        "gitexcluded.txt",
                        "gitignored.txt",
                        "ignored.txt",
                        "sub/child.txt",
                        "sub/visible.txt",
                    ]
                };
                assert_eq!(
                    files, expected,
                    "parallel={parallel} respect={respect_ignore_files}"
                );
            }
        }
    }

    #[tokio::test]
    async fn test_localfs_replace_overwrites_existing_file() {
        let (_dir, fs) = localfs();

        fs.write("/src.txt", b"fresh", 0, WriteFlag::Create)
            .await
            .unwrap();
        fs.write("/dst.txt", b"stale", 0, WriteFlag::Create)
            .await
            .unwrap();

        fs.replace("/src.txt", "/dst.txt").await.unwrap();

        assert!(fs.stat("/src.txt").await.is_err());
        let data = fs.read("/dst.txt", 0, 0).await.unwrap();
        assert_eq!(data, b"fresh");
    }

    #[tokio::test]
    async fn test_localfs_grep_case_insensitive() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.txt", "HELLO\n");

        let result = fs
            .grep(
                "/",
                "hello",
                GrepOptions {
                    recursive: true,
                    case_insensitive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(result.count, 1);
    }

    #[tokio::test]
    async fn test_localfs_grep_includes_context() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.txt", "first\nbefore\nhit\nafter\n");

        let result = fs
            .grep(
                "/",
                "hit",
                GrepOptions {
                    recursive: true,
                    before_context: 2,
                    after_context: 1,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(result.count, 1);
        let matched = &result.matches[0];
        assert_eq!(matched.line, 3);
        assert_eq!(matched.before_context.as_ref().unwrap()[0].content, "first");
        assert_eq!(
            matched.before_context.as_ref().unwrap()[1].content,
            "before"
        );
        assert_eq!(matched.after_context.as_ref().unwrap()[0].content, "after");
    }

    #[tokio::test]
    async fn test_localfs_grep_context_handles_adjacent_matches_and_file_boundaries() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.txt", "hit one\nhit two\nlast");

        let result = fs
            .grep(
                "/",
                "hit",
                GrepOptions {
                    recursive: true,
                    before_context: 2,
                    after_context: 2,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(result.count, 2);
        assert_eq!(result.matches[0].before_context.as_ref().unwrap().len(), 0);
        assert_eq!(
            result.matches[0]
                .after_context
                .as_ref()
                .unwrap()
                .iter()
                .map(|line| (line.line, line.content.as_str()))
                .collect::<Vec<_>>(),
            vec![(2, "hit two"), (3, "last")]
        );
        assert_eq!(
            result.matches[1]
                .before_context
                .as_ref()
                .unwrap()
                .iter()
                .map(|line| (line.line, line.content.as_str()))
                .collect::<Vec<_>>(),
            vec![(1, "hit one")]
        );
        assert_eq!(
            result.matches[1]
                .after_context
                .as_ref()
                .unwrap()
                .iter()
                .map(|line| (line.line, line.content.as_str()))
                .collect::<Vec<_>>(),
            vec![(3, "last")]
        );
    }

    #[tokio::test]
    async fn test_localfs_grep_node_limit_collects_trailing_context() {
        let (dir, fs) = localfs();
        let content = "hit\none\ntwo\nhit\n中文\n";
        write_file(dir.path(), "a.txt", content);

        let result = fs
            .grep(
                "/",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(1),
                    after_context: 2,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(result.count, 1);
        assert_eq!(result.matches[0].size, content.len() as u64);
        assert_eq!(
            result.matches[0]
                .after_context
                .as_ref()
                .unwrap()
                .iter()
                .map(|line| (line.line, line.content.as_str()))
                .collect::<Vec<_>>(),
            vec![(2, "one"), (3, "two")]
        );
    }

    #[tokio::test]
    async fn test_localfs_grep_missing_path_returns_not_found() {
        let (_dir, fs) = localfs();

        let err = fs
            .grep(
                "/does-not-exist",
                "hello",
                GrepOptions {
                    recursive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(err, Error::NotFound(_)));
    }

    #[tokio::test]
    async fn test_localfs_grep_does_not_inherit_parent_gitignore() {
        let dir = TempDir::new().unwrap();
        let mount_dir = dir.path().join("mount");
        std::fs::create_dir_all(&mount_dir).unwrap();

        // Parent .gitignore ignores the mounted directory entirely.
        write_file(dir.path(), ".gitignore", "mount/\n");
        write_file(&mount_dir, "a.txt", "hello\n");

        let fs = LocalFileSystem::new(mount_dir.to_str().unwrap()).unwrap();

        let result = fs
            .grep(
                "/",
                "hello",
                GrepOptions {
                    recursive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(result.count, 1);
        assert_eq!(result.matches[0].file, "a.txt");
    }

    #[tokio::test]
    async fn test_localfs_grep_returns_query_root_relative_paths() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), "sub/-a.txt", "hello --version\n");
        let fs = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();

        for pattern in ["--version", "hello"] {
            let result = fs
                .grep(
                    "/sub",
                    pattern,
                    GrepOptions {
                        recursive: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(result.count, 1);
            assert_eq!(result.matches[0].file, "-a.txt");
            assert_eq!(result.matches[0].content, "hello --version");

            let single_file = fs
                .grep(
                    "/sub/-a.txt",
                    pattern,
                    GrepOptions {
                        recursive: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(single_file.count, 1);
            assert_eq!(single_file.matches[0].file, ".");
            assert_eq!(single_file.matches[0].content, "hello --version");
        }
    }

    #[tokio::test]
    async fn test_localfs_grep_node_limit_zero_returns_empty() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.txt", "hello\n");
        let result = fs
            .grep(
                "/",
                "hello",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(0),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(result.count, 0);
        assert!(result.matches.is_empty());
    }

    /// Verify LocalFS callbacks scan hidden, binary, ignored and symlinked files but skip internals.
    #[tokio::test]
    async fn test_localfs_grep_callbacks_transform_and_propagate_errors() {
        use crate::core::types::GrepContentCallback;
        let (dir, fs) = localfs();
        for (path, content) in [
            ("sub/visible.txt", "alpha\n"), ("sub/.hidden.txt", "alpha\n"),
            ("sub/.gitignore", "ignored.txt\n"), ("sub/ignored.txt", "alpha\n"),
            ("sub/backend_meta.json", "alpha\n"), ("sub/.path.ovlock", "alpha\n"),
            ("sub/bad.txt", "BROKEN\n"),
        ] {
            write_file(dir.path(), path, content);
        }
        std::fs::write(dir.path().join("sub/bin.dat"), b"alpha\0tail\n").unwrap();
        #[cfg(unix)]
        {
            write_file(dir.path(), "linked/target.txt", "alpha\n");
            std::os::unix::fs::symlink("../linked", dir.path().join("sub/link")).unwrap();
        }
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_cb = Arc::clone(&seen);
        let upper: GrepContentCallback = Arc::new(move |path, data| {
            seen_cb.lock().unwrap().push(path.to_string());
            Ok(String::from_utf8_lossy(&data).to_uppercase().into_bytes())
        });
        let callbacks = [upper];
        let opts = GrepOptions { recursive: true, content_callbacks: &callbacks, ..Default::default() };
        let out = fs.grep("/sub", "ALPHA", opts).await.unwrap();
        let mut files: Vec<String> = out.matches.iter().map(|m| m.file.clone()).collect();
        files.sort();
        #[cfg(unix)]
        let expected = vec![".hidden.txt", "bin.dat", "ignored.txt", "link/target.txt", "visible.txt"];
        #[cfg(not(unix))]
        let expected = vec![".hidden.txt", "bin.dat", "ignored.txt", "visible.txt"];
        assert_eq!(files, expected);
        let seen_paths = seen.lock().unwrap();
        for path in ["/sub/visible.txt", "/sub/.hidden.txt", "/sub/ignored.txt", "/sub/bin.dat"] {
            assert!(seen_paths.iter().any(|p| p == path), "missing callback path {path}");
        }
        assert!(!seen_paths.iter().any(|p| p.contains("backend_meta") || p.contains(".path.ovlock")));
        drop(seen_paths);
        seen.lock().unwrap().clear();
        let single = fs.grep("/sub/visible.txt", "ALPHA", opts).await.unwrap();
        assert_eq!(single.matches[0].file, ".");
        assert_eq!(*seen.lock().unwrap(), vec!["/sub/visible.txt".to_string()]);
        let fail: GrepContentCallback = Arc::new(|path, data| {
            if path == "/sub/bad.txt" { Err(Error::invalid_operation("callback stop")) } else { Ok(data) }
        });
        let after: GrepContentCallback =
            Arc::new(|path, data| { assert_ne!(path, "/sub/bad.txt", "callback after failure must not run"); Ok(data) });
        let failing = [fail, after];
        let opts = GrepOptions { recursive: true, content_callbacks: &failing, ..Default::default() };
        let err = fs.grep("/sub", "BROKEN", opts).await.unwrap_err();
        assert!(err.to_string().contains("callback stop"));
    }

    /// Verify parallel callback grep matches sequential output and propagates callback failures.
    #[tokio::test]
    async fn test_localfs_parallel_grep_callbacks_match_sequential_and_propagate_errors() {
        use crate::core::types::GrepContentCallback;
        let dir = TempDir::new().unwrap();
        for i in 0..12 { write_file(dir.path(), &format!("sub/f{i:02}.txt"), "cipher-alpha\n"); }
        write_file(dir.path(), "sub/.hidden.txt", "cipher-alpha\n");
        let decode: GrepContentCallback = Arc::new(|_, data| {
            Ok(String::from_utf8_lossy(&data).replace("cipher", "PLAINTEXT").into_bytes())
        });
        let callbacks = [decode];
        let opts = GrepOptions { recursive: true, content_callbacks: &callbacks, ..Default::default() };
        let sequential = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        let parallel = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap().with_parallel_grep(true);
        let seq = sequential.grep("/sub", "PLAINTEXT", opts).await.unwrap();
        let par = parallel.grep("/sub", "PLAINTEXT", opts).await.unwrap();
        assert_eq!(seq.count, 13);
        let mut seq_json: Vec<String> = seq.matches.iter().map(|m| serde_json::to_string(m).unwrap()).collect();
        let mut par_json: Vec<String> = par.matches.iter().map(|m| serde_json::to_string(m).unwrap()).collect();
        seq_json.sort(); par_json.sort();
        assert_eq!(seq_json, par_json);
        let fail: GrepContentCallback = Arc::new(|path, data| {
            if path.ends_with("f00.txt") { Err(Error::invalid_operation("callback stop")) } else { Ok(data) }
        });
        let failing = [fail];
        let opts = GrepOptions { recursive: true, content_callbacks: &failing, ..Default::default() };
        let err = parallel.grep("/sub", "PLAINTEXT", opts).await.unwrap_err();
        assert!(err.to_string().contains("callback stop"));
    }

    #[tokio::test]
    async fn test_localfs_grep_exclude_path_applies_before_node_limit() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "excluded/x.txt", "hit\n");
        write_file(dir.path(), "ok/y.txt", "hit\n");

        let out = fs
            .grep(
                "/",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(1),
                    exclude_path: Some("/excluded"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        assert_eq!(out.matches.len(), 1);
        assert_eq!(out.matches[0].file, "ok/y.txt");
    }

    /// Verify scoped local grep executes callbacks on the calling thread.
    #[test]
    fn test_localfs_scoped_grep_runs_on_calling_thread() {
        use crate::core::types::GrepContentCallback;

        let (dir, _) = localfs();
        write_file(dir.path(), "visible.txt", "hit\n");
        let caller = std::thread::current().id();
        let callback: GrepContentCallback = Arc::new(move |_, bytes| {
            if std::thread::current().id() != caller {
                return Err(Error::invalid_operation("local grep spawned a worker"));
            }
            Ok(bytes)
        });
        let options = GrepOptions {
            level_limit: Some(1),
            content_callbacks: &[callback],
            ..Default::default()
        };
        let result =
            LocalFileSystem::grep_via_libs(dir.path(), "/", "hit", options, false, true).unwrap();
        assert_eq!(result.count, 1);
    }

    /// Verify both walkers skip pruned subtrees, and NAS also avoids opening their roots.
    #[cfg(unix)]
    #[tokio::test]
    async fn test_localfs_grep_prunes_directory_subtrees() {
        use crate::core::types::GrepContentCallback;
        use std::time::{Duration, UNIX_EPOCH};

        let (dir, fs) = localfs();
        write_file(dir.path(), "ok/visible.txt", "hit\n");
        write_file(dir.path(), "ok/deep/nested/beyond.txt", "hit\n");
        write_file(dir.path(), "excluded/nested/hidden.txt", "hit\n");
        let parallel = LocalFileSystem::new(dir.path().to_str().unwrap())
            .unwrap()
            .with_parallel_grep(true);
        let callback: GrepContentCallback = Arc::new(|_, bytes| Ok(bytes));
        let callbacks = [callback];
        let old = UNIX_EPOCH + Duration::from_secs(946_684_800);
        let times = fs::FileTimes::new().set_accessed(old);
        let mut opened = Vec::new();
        let boundaries = ["ok/deep", "excluded"];
        let descendants = ["ok/deep/nested", "excluded/nested"];
        for (mode, fs, prune_before_open) in [
            ("local", fs, false),
            ("local_to_nas", parallel, true),
        ] {
            for content_callbacks in [&[][..], callbacks.as_slice()] {
                for path in ["ok"].into_iter().chain(boundaries).chain(descendants) {
                    fs::File::open(dir.path().join(path)).unwrap().set_times(times).unwrap();
                }
                let options = GrepOptions {
                    recursive: true,
                    level_limit: Some(2),
                    exclude_path: Some("/excluded"),
                    content_callbacks,
                    ..Default::default()
                };
                let result = fs.grep("/", "hit", options).await.unwrap();
                assert_eq!(result.count, 1, "{mode}");
                assert_eq!(result.matches[0].file, "ok/visible.txt", "{mode}");
                // The allowed directory confirms whether this filesystem tracks access times.
                if fs::metadata(dir.path().join("ok")).unwrap().accessed().unwrap() > old {
                    for path in descendants
                        .into_iter()
                        .chain(boundaries.into_iter().filter(|_| prune_before_open))
                    {
                        if fs::metadata(dir.path().join(path)).unwrap().accessed().unwrap() != old {
                            opened.push((mode, !content_callbacks.is_empty(), path));
                        }
                    }
                }
            }
        }
        assert!(opened.is_empty(), "opened out-of-scope directories: {opened:?}");
    }

    #[tokio::test]
    async fn test_localfs_grep_exclude_path_is_query_root_relative_for_nested_query_root() {
        let (dir, fs) = localfs();
        let nested_root = dir.path().join("acct/resources/docs");
        write_file(&nested_root, "excluded/x.txt", "hit\n");
        write_file(&nested_root, "ok/y.txt", "hit\n");

        // Simulate MountableFS -> LocalFS: query root and exclude path are plugin-relative and nested.
        let out = fs
            .grep(
                "/acct/resources/docs",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(1),
                    exclude_path: Some("/acct/resources/docs/excluded"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        assert_eq!(out.matches.len(), 1);
        assert_eq!(out.matches[0].file, "ok/y.txt");
    }

    #[tokio::test]
    async fn test_localfs_grep_sizes_with_sparse_matches() {
        let dir = TempDir::new().unwrap();
        let first = "before\nhit first\nhit second\nafter\n";
        let second = "hit third\n";
        write_file(dir.path(), "iops_first.txt", first);
        write_file(dir.path(), "sub/iops_second.txt", second);
        for i in 0..64 {
            write_file(dir.path(), &format!("iops_quiet_{i:02}.txt"), "no match\n");
        }

        for parallel in [false, true] {
            let fs = LocalFileSystem::new(dir.path().to_str().unwrap())
                .unwrap()
                .with_parallel_grep(parallel);
            let result = fs
                .grep(
                    "/",
                    "hit",
                    GrepOptions {
                        recursive: true,
                        before_context: 1,
                        after_context: 1,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();

            assert_eq!(result.count, 3);
            assert_eq!(result.matches.len(), 3);
            for matched in &result.matches {
                let expected_size = match matched.file.as_str() {
                    "iops_first.txt" => first.len(),
                    "sub/iops_second.txt" => second.len(),
                    file => panic!("unexpected matched file: {file}"),
                };
                assert_eq!(matched.size, expected_size as u64);
            }
            let first_match = result
                .matches
                .iter()
                .find(|matched| matched.file == "iops_first.txt" && matched.line == 2)
                .unwrap();
            assert_eq!(
                first_match.before_context.as_ref().unwrap()[0].content,
                "before"
            );
            assert_eq!(
                first_match.after_context.as_ref().unwrap()[0].content,
                "hit second"
            );
        }
    }

    #[tokio::test]
    async fn test_localfs_grep_size_after_early_stop() {
        let dir = TempDir::new().unwrap();
        let content = format!(
            "before\nhit first\nafter\n{}",
            "unsearched tail\n".repeat(8192)
        );
        write_file(dir.path(), "iops_large.txt", &content);

        for parallel in [false, true] {
            let fs = LocalFileSystem::new(dir.path().to_str().unwrap())
                .unwrap()
                .with_parallel_grep(parallel);
            for scope in ["/", "/iops_large.txt"] {
                for files_with_matches in [false, true] {
                    let result = fs
                        .grep(
                            scope,
                            "hit",
                            GrepOptions {
                                recursive: true,
                                node_limit: Some(1),
                                files_with_matches,
                                before_context: 1,
                                after_context: 1,
                                ..Default::default()
                            },
                        )
                        .await
                        .unwrap();

                    assert_eq!(result.count, 1);
                    assert_eq!(result.matches.len(), 1);
                    assert_eq!(result.matches[0].size, content.len() as u64);
                    assert_eq!(result.matches[0].line, 2);
                    if files_with_matches {
                        assert!(result.matches[0].before_context.is_none());
                        assert!(result.matches[0].after_context.is_none());
                    } else {
                        assert_eq!(
                            result.matches[0].before_context.as_ref().unwrap()[0].content,
                            "before"
                        );
                        assert_eq!(
                            result.matches[0].after_context.as_ref().unwrap()[0].content,
                            "after"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn test_localfs_parallel_grep_matches_sequential() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), ".gitignore", "ignored.txt\n");
        write_file(dir.path(), "a.txt", "alpha hit\nplain\n");
        write_file(dir.path(), "ignored.txt", "hit\n");
        std::fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        write_file(dir.path(), ".hidden/secret.txt", "hit\n");
        write_file(dir.path(), "sub/b.txt", "hit deeper\n");
        write_file(dir.path(), "sub/deep/c.txt", "hit deepest\n");
        write_file(dir.path(), "sub/deep/too/deep.txt", "hit too deep\n");

        let options = GrepOptions {
            recursive: true,
            level_limit: Some(2),
            exclude_path: Some("/sub/deep"),
            before_context: 1,
            after_context: 1,
            ..Default::default()
        };

        let sequential = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        let parallel = LocalFileSystem::new(dir.path().to_str().unwrap())
            .unwrap()
            .with_parallel_grep(true);

        let seq = sequential.grep("/", "hit", options).await.unwrap();
        let par = parallel.grep("/", "hit", options).await.unwrap();

        // Parallel completion order is nondeterministic; compare sorted
        // serialized matches so every field (including context) is checked.
        let mut seq_json: Vec<String> = seq
            .matches
            .iter()
            .map(|m| serde_json::to_string(m).unwrap())
            .collect();
        seq_json.sort();
        let mut par_json: Vec<String> = par
            .matches
            .iter()
            .map(|m| serde_json::to_string(m).unwrap())
            .collect();
        par_json.sort();
        assert_eq!(seq_json, par_json);

        // gitignore, hidden, exclude, and depth filters must all hold.
        assert_eq!(par.count, 2);
        let files: Vec<&str> = par.matches.iter().map(|m| m.file.as_str()).collect();
        assert!(files.contains(&"a.txt"));
        assert!(files.contains(&"sub/b.txt"));
    }

    #[tokio::test]
    async fn test_matching_files_mode_caps_each_file_and_ignores_context() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), "a.txt", "before\nHIT one\nHIT two\nafter\n");
        write_file(dir.path(), "sub/b.txt", "hit three\nhit four\n");
        write_file(dir.path(), "sub/deep/c.txt", "hit too deep\n");
        write_file(dir.path(), "quiet.txt", "nothing here\n");
        for parallel in [false, true] {
            let fs = LocalFileSystem::new(dir.path().to_str().unwrap())
                .unwrap()
                .with_parallel_grep(parallel);
            let options = GrepOptions {
                recursive: true,
                case_insensitive: true,
                level_limit: Some(2),
                files_with_matches: true,
                before_context: 3,
                after_context: 3,
                ..Default::default()
            };
            let result = fs.grep("/", "hit", options).await.unwrap();
            let mut files: Vec<_> = result.matches.iter().map(|m| m.file.as_str()).collect();
            files.sort();
            assert_eq!(files, ["a.txt", "sub/b.txt"]);
            assert_eq!(result.count, 2);
            assert!(result
                .matches
                .iter()
                .all(|m| m.before_context.is_none() && m.after_context.is_none()));
            let single = fs.grep("/a.txt", "hit", options).await.unwrap();
            assert_eq!(single.count, 1);
            assert_eq!(single.matches[0].line, 2);
            let limited = fs
                .grep(
                    "/",
                    "hit",
                    GrepOptions {
                        node_limit: Some(1),
                        ..options
                    },
                )
                .await
                .unwrap();
            assert_eq!(limited.count, 1);
            let zero = fs
                .grep(
                    "/",
                    "hit",
                    GrepOptions {
                        node_limit: Some(0),
                        ..options
                    },
                )
                .await
                .unwrap();
            assert!(zero.matches.is_empty());
        }
    }

    #[tokio::test]
    async fn test_localfs_parallel_grep_respects_node_limit() {
        let dir = TempDir::new().unwrap();
        for i in 0..50 {
            write_file(dir.path(), &format!("f{i:02}.txt"), "hit\n");
        }

        let fs = LocalFileSystem::new(dir.path().to_str().unwrap())
            .unwrap()
            .with_parallel_grep(true);

        let out = fs
            .grep(
                "/",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 2);
        assert_eq!(out.matches.len(), 2);
        assert!(out.matches.iter().all(|matched| matched.size == 4));
    }

    #[test]
    fn test_localfs_parallel_grep_threads_follow_size_estimate() {
        let default = default_grep_concurrency();
        let ignore_default = std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(12);

        // Without an estimate the full grep concurrency window is used.
        assert_eq!(LocalFileSystem::grep_walk_threads(None), default);
        // Small estimates, including under-estimates, stop at `ignore`'s default.
        assert_eq!(LocalFileSystem::grep_walk_threads(Some(0)), ignore_default);
        assert_eq!(LocalFileSystem::grep_walk_threads(Some(1)), ignore_default);
        // Estimates inside the window are used as-is.
        assert_eq!(LocalFileSystem::grep_walk_threads(Some(13)), 13);
        // Larger estimates are capped by the window.
        assert_eq!(
            LocalFileSystem::grep_walk_threads(Some(default + 1)),
            default
        );
        assert_eq!(
            LocalFileSystem::grep_walk_threads(Some(usize::MAX)),
            default
        );
    }

    #[tokio::test]
    async fn test_localfs_parallel_grep_with_max_threads_matches_sequential() {
        let dir = TempDir::new().unwrap();
        for i in 0..20 {
            write_file(dir.path(), &format!("f{i:02}.txt"), "hit\n");
        }

        let options = GrepOptions {
            recursive: true,
            max_threads: Some(1),
            ..Default::default()
        };
        let sequential = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        let parallel = LocalFileSystem::new(dir.path().to_str().unwrap())
            .unwrap()
            .with_parallel_grep(true);

        let seq = sequential.grep("/", "hit", options).await.unwrap();
        let par = parallel.grep("/", "hit", options).await.unwrap();

        assert_eq!(par.count, 20);
        assert_eq!(par.matches.len(), seq.matches.len());
    }

    #[tokio::test]
    async fn test_localfs_mount_enables_parallel_grep_from_config() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), "a.txt", "hit\n");

        let fs = MountableFS::new();
        fs.register_plugin(LocalFSPlugin::new()).await;
        let params = HashMap::from([
            (
                "local_dir".to_string(),
                ConfigValue::String(dir.path().to_string_lossy().into_owned()),
            ),
            ("parallel_grep".to_string(), ConfigValue::Bool(true)),
        ]);
        fs.mount(PluginConfig::single_backend("localfs", "/local", params))
            .await
            .unwrap();

        let out = fs
            .grep(
                "/local",
                "hit",
                GrepOptions {
                    recursive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        assert_eq!(out.matches[0].file, "a.txt");
    }

    #[tokio::test]
    async fn test_localfs_mount_grep_ignore_config_and_validation() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), ".gitignore", "a.txt\n");
        write_file(dir.path(), "a.txt", "hit\n");
        for respect in [None, Some(true), Some(false)] {
            let mut params = HashMap::from([
                (
                    "local_dir".to_string(),
                    ConfigValue::String(dir.path().to_string_lossy().into_owned()),
                ),
                ("parallel_grep".to_string(), ConfigValue::Bool(true)),
            ]);
            if let Some(value) = respect {
                params.insert(
                    "grep_respect_ignore_files".to_string(),
                    ConfigValue::Bool(value),
                );
            }
            let config = PluginConfig::single_backend("localfs", "/local", params);
            let fs = MountableFS::new();
            fs.register_plugin(LocalFSPlugin::new()).await;
            fs.mount(config).await.unwrap();
            let out = fs
                .grep(
                    "/local",
                    "hit",
                    GrepOptions {
                        recursive: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(out.count, usize::from(respect == Some(false)));
        }

        let invalid = PluginConfig::single_backend(
            "localfs",
            "/local",
            HashMap::from([
                (
                    "local_dir".to_string(),
                    ConfigValue::String(dir.path().to_string_lossy().into_owned()),
                ),
                (
                    "grep_respect_ignore_files".to_string(),
                    ConfigValue::String("false".to_string()),
                ),
            ]),
        );
        assert!(LocalFSPlugin::new().validate(&invalid).await.is_err());
    }

    #[tokio::test]
    async fn test_localfs_glob_paginates_with_local_cursor_tokens() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.md", "");
        write_file(dir.path(), "b.md", "");
        write_file(dir.path(), "c.md", "");

        let first = fs
            .glob_directory("/", "**/*.md", false, Some(2), None, None)
            .await
            .unwrap();
        assert_eq!(
            first
                .entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec!["a.md", "b.md"]
        );
        assert!(first.next_token.is_some());
        assert_eq!(first.entries[0].path, "/a.md");

        let second = fs
            .glob_directory("/", "**/*.md", false, Some(2), None, first.next_token)
            .await
            .unwrap();
        assert_eq!(
            second
                .entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec!["c.md"]
        );
        assert!(second.next_token.is_none());
    }

    #[tokio::test]
    async fn test_localfs_glob_keeps_directory_matches() {
        let (dir, fs) = localfs();
        std::fs::create_dir_all(dir.path().join("folder")).unwrap();

        let out = fs
            .glob_directory("/", "**/*", false, None, None, None)
            .await
            .unwrap();
        assert_eq!(
            out.entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec!["folder"]
        );
        assert!(out.entries[0].is_dir);
    }

    #[test]
    fn test_localfs_relative_path_uses_forward_slashes() {
        let root = Path::new("root");
        let local = root.join("a").join("b.md");

        assert_eq!(
            LocalFileSystem::local_to_query_relative_path(root, &local).unwrap(),
            "a/b.md"
        );
    }

    #[tokio::test]
    async fn test_localfs_glob_respects_level_limit() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "top.md", "");
        write_file(dir.path(), "sub/nested.md", "");
        write_file(dir.path(), "sub/deeper/late.md", "");

        let out = fs
            .glob_directory("/", "**/*.md", false, None, Some(1), None)
            .await
            .unwrap();
        assert_eq!(
            out.entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec!["top.md"]
        );
    }

    #[tokio::test]
    async fn test_localfs_glob_rejects_token_from_different_query_scope() {
        let (dir, fs) = localfs();
        write_file(dir.path(), "a.md", "");
        write_file(dir.path(), "b.md", "");
        write_file(dir.path(), "c.md", "");

        let first = fs
            .glob_directory("/", "**/*.md", false, Some(2), None, None)
            .await
            .unwrap();
        let err = fs
            .glob_directory("/", "**/*.txt", false, Some(2), None, first.next_token)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::InvalidOperation(_)));
    }

    #[tokio::test]
    async fn test_localfs_glob_skips_hidden_files_but_keeps_hidden_dirs() {
        let (dir, fs) = localfs();
        write_file(dir.path(), ".hidden.md", "");
        write_file(dir.path(), ".hidden_dir/nested.md", "");

        let out = fs
            .glob_directory("/", "**/*.md", false, None, None, None)
            .await
            .unwrap();
        assert_eq!(
            out.entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec![".hidden_dir/nested.md"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_localfs_glob_defers_late_subtree_errors_to_later_pages() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, fs) = localfs();
        write_file(dir.path(), "a.md", "");
        write_file(dir.path(), "b.md", "");
        write_file(dir.path(), "c.md", "");
        std::fs::create_dir_all(dir.path().join("z_blocked")).unwrap();
        write_file(dir.path(), "z_blocked/late.md", "");

        let blocked_dir = dir.path().join("z_blocked");
        let old_mode = std::fs::metadata(&blocked_dir)
            .unwrap()
            .permissions()
            .mode();
        let mut perms = std::fs::metadata(&blocked_dir).unwrap().permissions();
        perms.set_mode(0);
        std::fs::set_permissions(&blocked_dir, perms).unwrap();

        let first = fs
            .glob_directory("/", "**/*.md", false, Some(2), None, None)
            .await;
        assert!(first.is_ok());
        let first = first.unwrap();
        assert_eq!(
            first
                .entries
                .iter()
                .map(|entry| entry.rel_path.clone())
                .collect::<Vec<_>>(),
            vec!["a.md", "b.md"]
        );
        assert!(first.next_token.is_some());

        let out = fs
            .glob_directory("/", "**/*.md", false, Some(2), None, first.next_token)
            .await;

        let mut restore = std::fs::metadata(&blocked_dir).unwrap().permissions();
        restore.set_mode(old_mode);
        std::fs::set_permissions(&blocked_dir, restore).unwrap();

        assert!(out.is_err());
    }
}

/// LocalFS plugin
pub struct LocalFSPlugin {
    config_params: Vec<ConfigParameter>,
}

impl LocalFSPlugin {
    /// Create a new LocalFS plugin
    pub fn new() -> Self {
        Self {
            config_params: vec![
                ConfigParameter::required_string(
                    "local_dir",
                    "Local directory path to expose (must exist)",
                ),
                ConfigParameter::optional(
                    "parallel_grep",
                    "bool",
                    "false",
                    "Grep directories with a parallel walk. Intended for locally-mounted NAS volumes where per-file I/O latency dominates",
                ),
                ConfigParameter::optional(
                    "parallel_stat",
                    "bool",
                    "false",
                    "Read directory entry metadata in parallel for NAS-backed mounts",
                ),
                ConfigParameter::optional(
                    "grep_respect_ignore_files",
                    "bool",
                    "true",
                    "Read .ignore and Git ignore rules during ordinary grep. Disable for managed NAS data to avoid per-directory metadata probes",
                ),
            ],
        }
    }
}

#[async_trait]
impl ServicePlugin for LocalFSPlugin {
    fn name(&self) -> &str {
        "localfs"
    }

    fn readme(&self) -> &str {
        r#"LocalFS Plugin - Local File System Mount

This plugin mounts a local directory into RAGFS virtual file system.

FEATURES:
  - Mount any local directory into RAGFS
  - Full POSIX file system operations
  - Direct access to local files and directories
  - Preserves file permissions and timestamps
  - Efficient file operations (no copying)

CONFIGURATION:

  Basic configuration:
  [plugins.localfs]
  enabled = true
  path = "/local"

    [plugins.localfs.config]
    local_dir = "/path/to/local/directory"

  NAS-backed mount (parallel metadata reads and directory grep):
  [plugins.localfs]
  enabled = true
  path = "/local"

    [plugins.localfs.config]
    local_dir = "/mnt/nas/openviking"
    parallel_grep = true
    parallel_stat = true
    grep_respect_ignore_files = false

  Multiple local mounts:
  [plugins.localfs_home]
  enabled = true
  path = "/home"

    [plugins.localfs_home.config]
    local_dir = "/Users/username"

USAGE:

  List directory:
    agfs ls /local

  Read a file:
    agfs cat /local/file.txt

  Write to a file:
    agfs write /local/file.txt "Hello, World!"

  Create a directory:
    agfs mkdir /local/newdir

  Remove a file:
    agfs rm /local/file.txt

NOTES:
  - Changes are directly applied to local file system
  - File permissions are preserved and can be modified
  - Be careful with rm -r as it permanently deletes files

VERSION: 1.0.0
"#
    }

    async fn validate(&self, config: &PluginConfig) -> Result<()> {
        // Validate local_dir parameter
        let local_dir = config
            .params
            .get("local_dir")
            .and_then(|v| match v {
                ConfigValue::String(s) => Some(s),
                _ => None,
            })
            .ok_or_else(|| Error::plugin("local_dir is required in configuration".to_string()))?;

        // Check if path exists
        let path = Path::new(local_dir);
        if !path.exists() {
            return Err(Error::plugin(format!(
                "base path does not exist: {}",
                local_dir
            )));
        }

        // Verify it's a directory
        if !path.is_dir() {
            return Err(Error::plugin(format!(
                "base path is not a directory: {}",
                local_dir
            )));
        }

        // Validate boolean options when present.
        for name in [
            "parallel_grep",
            "parallel_stat",
            "grep_respect_ignore_files",
        ] {
            if let Some(value) = config.params.get(name) {
                if !matches!(value, ConfigValue::Bool(_)) {
                    return Err(Error::config(format!("invalid {name}: expected bool")));
                }
            }
        }

        Ok(())
    }

    async fn initialize(&self, config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        // Parse configuration
        let local_dir = config
            .params
            .get("local_dir")
            .and_then(|v| match v {
                ConfigValue::String(s) => Some(s),
                _ => None,
            })
            .ok_or_else(|| Error::plugin("local_dir is required".to_string()))?;

        let parallel_grep = config
            .params
            .get("parallel_grep")
            .and_then(|v| match v {
                ConfigValue::Bool(b) => Some(*b),
                _ => None,
            })
            .unwrap_or(false);

        let parallel_stat = config
            .params
            .get("parallel_stat")
            .and_then(ConfigValue::as_bool)
            .unwrap_or(false);

        let fs = LocalFileSystem::new(local_dir)?
            .with_parallel_grep(parallel_grep)
            .with_grep_respect_ignore_files(
                config
                    .params
                    .get("grep_respect_ignore_files")
                    .and_then(ConfigValue::as_bool)
                    .unwrap_or(true),
            )
            .with_parallel_stat(parallel_stat);
        Ok(Box::new(fs))
    }

    fn config_params(&self) -> &[ConfigParameter] {
        &self.config_params
    }
}
