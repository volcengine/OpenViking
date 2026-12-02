//! LocalFS plugin - Local file system mount
//!
//! This plugin mounts a local directory into RAGFS virtual file system,
//! providing direct access to local files and directories.

mod namespace;

use self::namespace::{lock_paths, physical_path, Access};
use async_trait::async_trait;
use std::fs;
use std::path::{Path, PathBuf};

use std::io::{self, ErrorKind};

use grep_regex::RegexMatcher;
use grep_searcher::{
    BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkContextKind, SinkMatch,
};
use ignore::WalkBuilder;

use crate::core::errors::{Error, Result};
use crate::core::filesystem::{validate_virtual_path, FileSystem};
use crate::core::glob::{decode_offset_token, encode_offset_token, PreparedGlob};
use crate::core::grep::GrepLineCollector;
use crate::core::plugin::ServicePlugin;
use crate::core::types::{
    ConfigParameter, FileInfo, GlobEntry, GlobPage, GrepContextLine, GrepOptions, GrepResult,
    PluginConfig, WriteFlag,
};

// Deliberately not a valid AGFS UTF-8 name. These physical staging files never enter the
// virtual namespace, even when a crashed writer leaves one behind.
#[cfg(unix)]
const ATOMIC_STAGE_PREFIX: &[u8] = b".ragfs.atomic.\xff";
#[cfg(unix)]
const REMOVAL_STAGE_PREFIX: &[u8] = b".ragfs.atomic.\xffgc.";
#[cfg(unix)]
const REMOVAL_INTENT: &str = "intent";
#[cfg(unix)]
const REMOVAL_TREE: &str = "tree";

fn is_atomic_stage_name(name: &std::ffi::OsStr) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        name.as_bytes().starts_with(ATOMIC_STAGE_PREFIX)
    }
    #[cfg(not(unix))]
    {
        let _ = name;
        false
    }
}

struct LocalGrepSink<'a> {
    file: String,
    collector: GrepLineCollector<'a>,
}

impl<'a> LocalGrepSink<'a> {
    fn new(
        file: String,
        before_context: usize,
        after_context: usize,
        limit: usize,
        result: &'a mut GrepResult,
    ) -> Self {
        Self {
            collector: GrepLineCollector::new(
                file.clone(),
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
        })
    }

    /// Resolve a virtual path to actual local path
    fn resolve_path(&self, path: &str) -> Result<PathBuf> {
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

    async fn lock_legacy_paths(
        &self,
        targets: Vec<(PathBuf, bool)>,
    ) -> Result<Option<Vec<fs::File>>> {
        let base = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let targets: Vec<_> = targets
                .iter()
                .map(|(path, tree)| (path.as_path(), *tree))
                .collect();
            lock_paths(&base, &targets, Access::Legacy)
        })
        .await
    }

    fn require_non_root_mutation(base_path: &Path, path: &Path) -> Result<()> {
        if cfg!(unix)
            && (path == base_path
                || (fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
                    && fs::canonicalize(path)
                        .is_ok_and(|resolved| base_path.starts_with(resolved))))
        {
            return Err(Error::invalid_operation(
                "cannot remove or replace the LocalFS mount root",
            ));
        }
        Ok(())
    }

    fn is_bucket_status_parent(base_path: &Path, parent: &Path) -> bool {
        let Ok(relative) = parent.strip_prefix(base_path) else {
            return false;
        };
        let parts: Vec<_> = relative.iter().collect();
        match parts.as_slice() {
            [system, tasks, state] | [_, system, tasks, state] => {
                *system == "_system"
                    && *tasks == "tasks_bucketed"
                    && (*state == "completed" || *state == "failed")
            }
            _ => false,
        }
    }

    fn is_bucket_date(value: &[u8]) -> bool {
        value.len() == 8 && value.iter().all(u8::is_ascii_digit)
    }

    async fn remove_all_with(
        &self,
        path: &str,
        cleanup: impl FnOnce(&Path) -> io::Result<()> + Send + 'static,
    ) -> Result<()> {
        let target = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let base_path = self.base_path.clone();
        let virtual_path = path.to_owned();
        Self::run_blocking_fs(move || {
            let remove_error = |error| Error::plugin(format!("failed to remove: {error}"));
            if let Some(parent) = target.parent() {
                if Self::is_bucket_status_parent(&base_path, parent)
                    && target
                        .file_name()
                        .and_then(|file| file.to_str())
                        .is_some_and(|date| Self::is_bucket_date(date.as_bytes()))
                {
                    #[cfg(unix)]
                    return Self::remove_bucket_detached(
                        &base_path,
                        &target,
                        parent,
                        &virtual_path,
                        cleanup,
                    );
                    #[cfg(not(unix))]
                    return Err(Error::NotSupported(
                        "versioned LocalFS bucket GC requires Unix namespace locking".into(),
                    ));
                }
            }
            if cfg!(unix) && target == base_path {
                // Keep the mount's anchor inode, but work one child subtree at a time.
                for entry in fs::read_dir(&target)? {
                    let path = entry?.path();
                    let _custody = lock_paths(&base_path, &[(&path, true)], Access::Legacy)?;
                    match fs::symlink_metadata(&path) {
                        Ok(metadata) if metadata.is_dir() => {
                            fs::remove_dir_all(&path).map_err(remove_error)?
                        }
                        Ok(_) => fs::remove_file(&path).map_err(remove_error)?,
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Err(error) => return Err(error.into()),
                    }
                }
                return Ok(());
            }
            let namespace = lock_paths(&base_path, &[(&target, true)], Access::Legacy)?;
            if !target.exists() {
                return Err(Error::NotFound(virtual_path));
            }
            if namespace.is_some() {
                Self::require_non_root_mutation(&base_path, &target)?;
            }
            cleanup(&target).map_err(remove_error)
        })
        .await
    }

    #[cfg(unix)]
    fn remove_bucket_detached(
        base_path: &Path,
        target: &Path,
        parent: &Path,
        virtual_path: &str,
        cleanup: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<()> {
        use std::io::Write;
        use std::os::unix::ffi::OsStrExt;

        let namespace = lock_paths(base_path, &[(target, true)], Access::Tree)?;
        let metadata =
            fs::symlink_metadata(target).map_err(|error| Self::map_error(virtual_path, error))?;
        if !metadata.is_dir() {
            return Err(Error::NotADirectory(virtual_path.to_owned()));
        }
        // Stage beside the bucket: the status parent is on the target filesystem, including
        // nested mounts, and the backing mount root need not be writable.
        let stage = tempfile::Builder::new()
            .prefix(std::ffi::OsStr::from_bytes(REMOVAL_STAGE_PREFIX))
            .tempdir_in(parent)?
            .keep();
        let lease = fs::File::open(&stage)?;
        lease.lock()?;
        let mut intent = fs::File::create(stage.join(REMOVAL_INTENT))?;
        intent.write_all(
            target
                .file_name()
                .expect("date bucket has a name")
                .as_bytes(),
        )?;
        intent.sync_all()?;
        drop(intent);
        Self::sync_atomic_parent(&stage)?;
        Self::sync_atomic_parent(parent)?;
        fs::rename(target, stage.join(REMOVAL_TREE))?;
        Self::sync_atomic_parent(&stage)?;
        Self::sync_atomic_parent(parent)?;
        drop(namespace);

        Self::finish_directory_removal(&stage, parent, cleanup)?;
        drop(lease);
        Ok(())
    }

    #[cfg(unix)]
    fn finish_directory_removal(
        stage: &Path,
        parent: &Path,
        cleanup: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<bool> {
        let detached = stage.join(REMOVAL_TREE);
        let intent = stage.join(REMOVAL_INTENT);
        let removed = match fs::symlink_metadata(&detached) {
            Ok(metadata) if metadata.is_dir() => {
                let date = fs::read(&intent)?;
                if !Self::is_bucket_date(&date) {
                    return Err(Error::invalid_operation(
                        "invalid detached directory removal intent",
                    ));
                }
                cleanup(&detached).map_err(|error| {
                    Error::plugin(format!("failed to remove detached tree: {error}"))
                })?;
                true
            }
            Ok(_) => return Err(Error::invalid_operation("detached tree is not a directory")),
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        // Persist physical removal before deleting its recovery metadata. No tree with a
        // missing intent can be produced by an interrupted successful cleanup.
        Self::sync_atomic_parent(stage)?;
        match fs::remove_file(&intent) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        fs::remove_dir(stage)?;
        Self::sync_atomic_parent(parent)?;
        Ok(removed)
    }

    #[cfg(unix)]
    fn recover_bucket_removals(base_path: &Path, parent: &Path) -> Result<usize> {
        use std::os::unix::ffi::OsStrExt;

        let stages = {
            let _namespace = match lock_paths(base_path, &[(parent, true)], Access::Scan) {
                Ok(namespace) => namespace,
                Err(Error::NotFound(_)) => return Ok(0),
                Err(error) => return Err(error),
            };
            let entries = match fs::read_dir(parent) {
                Ok(entries) => entries,
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
                Err(error) => return Err(error.into()),
            };
            let mut stages = Vec::new();
            for entry in entries {
                let entry = entry?;
                if entry
                    .file_name()
                    .as_bytes()
                    .starts_with(REMOVAL_STAGE_PREFIX)
                {
                    if !entry.file_type()?.is_dir() {
                        return Err(Error::invalid_operation(
                            "detached directory staging path is not a directory",
                        ));
                    }
                    stages.push(entry.path());
                }
            }
            stages
        };
        let mut removed = 0;
        for stage in stages {
            let lease = match fs::File::open(&stage) {
                Ok(lease) => lease,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            match lease.try_lock() {
                Ok(()) => {}
                Err(fs::TryLockError::WouldBlock) => {
                    return Err(Error::would_block(
                        "a staged directory removal is still active",
                    ))
                }
                Err(fs::TryLockError::Error(error)) => return Err(error.into()),
            }
            if Self::open_file_matches_path(&lease, &stage)? {
                removed += usize::from(Self::finish_directory_removal(&stage, parent, |tree| {
                    fs::remove_dir_all(tree)
                })?);
            }
        }
        Ok(removed)
    }

    fn open_atomic_file(path: &Path, writable: bool) -> Result<fs::File> {
        let display = || path.display().to_string();
        let map_open_error = |error: io::Error| match error.kind() {
            ErrorKind::NotFound => Error::NotFound(display()),
            _ => Error::Io(error),
        };
        let metadata = fs::symlink_metadata(path).map_err(map_open_error)?;
        if metadata.is_dir() {
            return Err(Error::IsADirectory(display()));
        }
        if !metadata.is_file() {
            return Err(Error::invalid_operation(
                "atomic I/O requires a regular file",
            ));
        }
        fs::OpenOptions::new()
            .read(true)
            .write(writable)
            .open(path)
            .map_err(map_open_error)
    }

    fn atomic_snapshot(mut file: &fs::File) -> Result<(Vec<u8>, Vec<u8>)> {
        use sha2::{Digest, Sha256};
        use std::io::Read;

        let metadata = file.metadata()?;
        let mut data = Vec::new();
        file.read_to_end(&mut data)?;
        let mut version = Sha256::new();
        // Include file identity so an identical-byte atomic replacement invalidates old tokens.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            for value in [
                metadata.dev(),
                metadata.ino(),
                metadata.mtime() as u64,
                metadata.mtime_nsec() as u64,
                metadata.ctime() as u64,
                metadata.ctime_nsec() as u64,
            ] {
                version.update(value.to_le_bytes());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            let (volume, index) = Self::windows_file_identity(file)?;
            version.update(volume.to_le_bytes());
            version.update(index.to_le_bytes());
            version.update(metadata.last_write_time().to_le_bytes());
        }
        version.update(&data);
        Ok((data, version.finalize().to_vec()))
    }

    fn sync_atomic_parent(path: &Path) -> Result<()> {
        #[cfg(unix)]
        fs::File::open(path)?.sync_all()?;
        #[cfg(not(unix))]
        let _ = path;
        Ok(())
    }

    #[cfg(unix)]
    fn publish_atomic_file(
        path: PathBuf,
        data: Vec<u8>,
        condition: crate::core::AtomicWriteCondition<'_>,
    ) -> Result<bool> {
        use crate::core::AtomicWriteCondition::*;
        use std::io::Write;
        use std::os::unix::ffi::OsStrExt;

        let existing = match condition {
            Absent => {
                match fs::symlink_metadata(&path) {
                    Ok(_) => return Ok(false),
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
                None
            }
            _ => match Self::open_atomic_file(&path, true) {
                Ok(file) => {
                    if let Matches(expected) = condition {
                        if Self::atomic_snapshot(&file)?.1 != expected {
                            return Ok(false);
                        }
                    }
                    Some(file)
                }
                Err(Error::NotFound(_) | Error::IsADirectory(_))
                    if matches!(condition, Matches(_)) =>
                {
                    return Ok(false)
                }
                Err(Error::NotFound(_)) => None,
                Err(error) => return Err(error),
            },
        };
        let parent = path
            .parent()
            .ok_or_else(|| Error::invalid_operation("atomic write needs a parent directory"))?;
        let mut stage = tempfile::Builder::new()
            .prefix(std::ffi::OsStr::from_bytes(ATOMIC_STAGE_PREFIX))
            .tempfile_in(parent)
            .map_err(|error| match error.kind() {
                ErrorKind::NotFound => Error::NotFound(parent.display().to_string()),
                _ => Error::Io(error),
            })?;
        stage.write_all(&data)?;
        if let Some(file) = existing {
            stage
                .as_file()
                .set_permissions(file.metadata()?.permissions())?;
        }
        stage.as_file().sync_all()?;
        if matches!(condition, Absent) {
            match stage.persist_noclobber(&path) {
                Ok(_) => {}
                Err(error) if error.error.kind() == ErrorKind::AlreadyExists => return Ok(false),
                Err(error) => return Err(error.error.into()),
            }
        } else {
            stage.persist(&path).map_err(|error| error.error)?;
        }
        Self::sync_atomic_parent(parent)?;
        Ok(true)
    }

    #[cfg(not(unix))]
    fn publish_atomic_file(
        _path: PathBuf,
        _data: Vec<u8>,
        _condition: crate::core::AtomicWriteCondition<'_>,
    ) -> Result<bool> {
        Err(Error::NotSupported(
            "LocalFS versioned I/O requires Unix namespace locking".into(),
        ))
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

    /// Read directory-entry metadata, tolerating entries removed after readdir yielded them.
    fn read_entry_metadata(entry: &fs::DirEntry) -> Result<Option<fs::Metadata>> {
        match entry.metadata() {
            Ok(metadata) => Ok(Some(metadata)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(Error::plugin(format!("failed to get metadata: {}", error))),
        }
    }

    /// Map local file failures into stable filesystem error categories.
    fn map_error(path: &str, error: std::io::Error) -> Error {
        if error.kind() == std::io::ErrorKind::NotFound {
            return Error::NotFound(path.to_string());
        }
        Error::plugin(format!("failed to read file: {}", error))
    }

    /// Run blocking local filesystem work on a dedicated thread.
    async fn run_blocking_fs<T, F>(job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T> + Send + 'static,
    {
        tokio::task::spawn_blocking(job)
            .await
            .map_err(|e| Error::Internal(format!("spawn_blocking failed: {}", e)))?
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
    /// The traversal respects ignore files and skips hidden and binary files.
    /// - respect .gitignore/.ignore
    /// - skip hidden files/dirs by default
    /// - skip binary files by default
    fn grep_via_libs(
        base_path: &Path,
        virtual_path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        let local_root = Self::resolve_virtual_path(base_path, virtual_path);
        if !local_root.exists() {
            return Err(Error::NotFound(virtual_path.to_string()));
        }

        if options.node_limit == Some(0) {
            return Ok(GrepResult::new());
        }

        // Build the matcher using Rust `regex` semantics.
        let regex_pattern = if options.case_insensitive {
            format!("(?i){}", pattern)
        } else {
            pattern.to_string()
        };

        let matcher = RegexMatcher::new_line_matcher(&regex_pattern)
            .map_err(|e| Error::InvalidOperation(format!("Invalid regex pattern: {}", e)))?;

        let mut searcher = SearcherBuilder::new()
            .line_number(true)
            .binary_detection(BinaryDetection::quit(b'\x00'))
            .before_context(options.before_context)
            .after_context(options.after_context)
            .build();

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
                file_virtual,
                options,
                limit,
                &mut out,
            );
            return Ok(out);
        }

        // Directory traversal uses ignore::WalkBuilder with explicit search defaults.
        //
        // NOTE: We intentionally do NOT inherit ignore rules from parent directories.
        // In OpenViking, a localfs mount may live under a git repo whose root `.gitignore`
        // ignores the storage directory (e.g. `data/`). Inheriting parent ignore rules would
        // cause grep to return empty results unexpectedly.
        let mut builder = WalkBuilder::new(&local_root);
        builder
            // In ignore crate, hidden(true) means "ignore hidden" (enabled by default).
            // Keep hidden entries excluded.
            .hidden(true)
            .parents(false)
            .ignore(true)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true);
        // Apply git-related ignore rules even if the target directory isn't inside a git repo.
        builder.require_git(false);
        if !options.recursive && local_root.is_dir() {
            builder.max_depth(Some(1));
        }

        for dent in builder.build() {
            if out.count >= limit {
                break;
            }

            let dent = match dent {
                Ok(d) => d,
                Err(_) => continue,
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

            if let Some(excl_rel) = exclude_rel.as_deref() {
                if Self::is_excluded_virtual(&file_virtual, excl_rel) {
                    continue;
                }
            }

            if let Some(max_depth) = options.level_limit {
                if Self::virtual_depth(&file_virtual) > max_depth {
                    continue;
                }
            }

            Self::grep_file_via_searcher(
                &mut searcher,
                &matcher,
                file_path,
                file_virtual,
                options,
                limit,
                &mut out,
            );
        }

        Ok(out)
    }

    fn grep_file_via_searcher(
        searcher: &mut Searcher,
        matcher: &RegexMatcher,
        file_path: &Path,
        file_virtual: String,
        options: GrepOptions<'_>,
        limit: usize,
        result: &mut GrepResult,
    ) {
        let sink = LocalGrepSink::new(
            file_virtual,
            options.before_context,
            options.after_context,
            limit,
            result,
        );
        // File-level errors are not fatal here.
        let _ = searcher.search_path(matcher, file_path, sink);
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
            .filter_entry(|entry| !is_atomic_stage_name(entry.file_name()))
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

#[async_trait]
impl FileSystem for LocalFileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let _namespace = self
            .lock_legacy_paths(vec![(local_path.clone(), false)])
            .await?;

        // Check if file already exists
        if local_path.exists() {
            return Err(Error::AlreadyExists(path.to_string()));
        }

        // Check if parent directory exists
        if let Some(parent) = local_path.parent() {
            if !parent.exists() {
                return Err(Error::NotFound(parent.to_string_lossy().to_string()));
            }
        }

        // Create empty file
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&local_path)
            .map_err(|e| match e.kind() {
                ErrorKind::AlreadyExists => Error::AlreadyExists(path.to_string()),
                _ => Error::plugin(format!("failed to create file: {e}")),
            })?;

        Ok(())
    }

    async fn mkdir(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        if local_path.exists() {
            return Err(Error::AlreadyExists(path.to_string()));
        }
        let _namespace = {
            let path = local_path.clone();
            let base = self.base_path.clone();
            Self::run_blocking_fs(move || {
                lock_paths(&base, &[(&path, false)], Access::MakeDirectory)
            })
            .await?
        };

        // Check if directory already exists
        if local_path.exists() {
            return Err(Error::AlreadyExists(path.to_string()));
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
                Err(Error::AlreadyExists(path.to_string()))
            }
            Err(e) => Err(Error::plugin(format!("failed to create directory: {}", e))),
        }
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let _namespace = self
            .lock_legacy_paths(vec![(local_path.clone(), true)])
            .await?;
        let keep_root = cfg!(unix) && _namespace.is_some() && local_path == self.base_path;
        if _namespace.is_some() && !keep_root {
            Self::require_non_root_mutation(&self.base_path, &local_path)?;
        }

        // Check if exists
        if !local_path.exists() {
            return Err(Error::NotFound(path.to_string()));
        }

        // If directory, check if empty
        if local_path.is_dir() {
            let entries = fs::read_dir(&local_path)
                .map_err(|e| Error::plugin(format!("failed to read directory: {}", e)))?;

            for entry in entries {
                if !keep_root || !is_atomic_stage_name(&entry?.file_name()) {
                    return Err(Error::plugin(format!("directory not empty: {}", path)));
                }
            }
            if keep_root {
                return Ok(());
            }
        }

        // Remove file or empty directory
        fs::remove_file(&local_path)
            .or_else(|_| fs::remove_dir(&local_path))
            .map_err(|e| Error::plugin(format!("failed to remove: {}", e)))?;

        Ok(())
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        self.remove_all_with(path, |target| fs::remove_dir_all(target))
            .await
    }

    async fn recover_directory_removals(&self, parent_path: &str) -> Result<usize> {
        let parent = self.resolve_path(parent_path)?;
        if !Self::is_bucket_status_parent(&self.base_path, &parent) {
            return Ok(0);
        }
        #[cfg(unix)]
        {
            let base_path = self.base_path.clone();
            Self::run_blocking_fs(move || Self::recover_bucket_removals(&base_path, &parent)).await
        }
        #[cfg(not(unix))]
        Err(Error::NotSupported(
            "versioned LocalFS bucket GC requires Unix namespace locking".into(),
        ))
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let local_path = self.resolve_path(path)?;

        // Check if exists and is not a directory
        let metadata = fs::metadata(&local_path).map_err(|_| Error::NotFound(path.to_string()))?;

        if metadata.is_dir() {
            return Err(Error::plugin(format!("is a directory: {}", path)));
        }

        // Read file
        let data = fs::read(&local_path).map_err(|e| Self::map_error(path, e))?;

        // Apply offset and size
        let file_size = data.len() as u64;
        let start = offset.min(file_size) as usize;
        let end = if size == 0 {
            data.len()
        } else {
            (offset + size).min(file_size) as usize
        };

        if start >= data.len() {
            Ok(vec![])
        } else {
            Ok(data[start..end].to_vec())
        }
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, true);
        let _namespace = self
            .lock_legacy_paths(vec![(local_path.clone(), false)])
            .await?;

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
        let mut file = options.open(&local_path).map_err(|e| {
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

    async fn read_versioned(&self, path: &str) -> Result<(Vec<u8>, Vec<u8>)> {
        let path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace = lock_paths(&base_path, &[(&path, false)], Access::ReadVersioned)?;
            Self::atomic_snapshot(&Self::open_atomic_file(&path, false)?)
        })
        .await
    }

    async fn write_atomic(
        &self,
        path: &str,
        data: &[u8],
        condition: crate::core::AtomicWriteCondition<'_>,
    ) -> Result<bool> {
        use crate::core::AtomicWriteCondition::*;

        let path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        if path == self.base_path {
            return Err(Error::IsADirectory(path.display().to_string()));
        }
        let data = data.to_vec();
        let expected = match condition {
            Matches(version) => Some(version.to_vec()),
            _ => None,
        };
        let create_only = matches!(condition, Absent);
        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace = lock_paths(&base_path, &[(&path, false)], Access::WriteVersioned)?;
            let condition = match expected.as_deref() {
                Some(version) => Matches(version),
                None if create_only => Absent,
                None => Any,
            };
            Self::publish_atomic_file(path, data, condition)
        })
        .await
        .or_else(|error| match error {
            Error::NotFound(_) if matches!(condition, Matches(_)) => Ok(false),
            _ => Err(error),
        })
    }

    async fn remove_versioned(&self, path: &str, version: &[u8]) -> Result<bool> {
        let path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let version = version.to_vec();
        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace = match lock_paths(&base_path, &[(&path, false)], Access::WriteVersioned)
            {
                Ok(namespace) => namespace,
                Err(Error::NotFound(_)) => return Ok(false),
                Err(error) => return Err(error),
            };
            let file = match Self::open_atomic_file(&path, true) {
                Ok(file) => file,
                Err(Error::NotFound(_) | Error::IsADirectory(_)) => return Ok(false),
                Err(error) => return Err(error),
            };
            if Self::atomic_snapshot(&file)?.1 != version {
                return Ok(false);
            }
            match fs::remove_file(&path) {
                Ok(()) => {
                    Self::sync_atomic_parent(
                        path.parent().expect("regular mounted file has a parent"),
                    )?;
                    Ok(true)
                }
                Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
                Err(error) => Err(error.into()),
            }
        })
        .await
    }

    /// Atomically replace a local file when its current content exactly matches `expected`.
    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, true);
        let expected = expected.to_vec();
        let new_data = new_data.to_vec();
        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace = match lock_paths(&base_path, &[(&local_path, false)], Access::Legacy) {
                Ok(namespace) => namespace,
                Err(Error::NotFound(_)) => return Ok(false),
                Err(error) => return Err(error),
            };
            Self::compare_and_write_locked(local_path, expected, new_data)
        })
        .await
    }

    /// Atomically remove a local file when its current content exactly matches `expected`.
    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let local_path = physical_path(self.resolve_path(path)?, &self.base_path, false);
        let expected = expected.to_vec();
        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace = match lock_paths(&base_path, &[(&local_path, false)], Access::Legacy) {
                Ok(namespace) => namespace,
                Err(Error::NotFound(_)) => return Ok(false),
                Err(error) => return Err(error),
            };
            Self::compare_and_remove_locked(local_path, expected)
        })
        .await
    }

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

        let entries = Self::run_blocking_fs(move || {
            // Check if directory exists
            if !local_path.exists() {
                return Err(Error::NotFound(path.clone()));
            }

            if !local_path.is_dir() {
                return Err(Error::NotADirectory(path));
            }

            // Read directory
            let entries = fs::read_dir(&local_path)
                .map_err(|e| Error::plugin(format!("failed to read directory: {}", e)))?;

            let mut files = Vec::new();
            for entry in entries {
                let entry =
                    entry.map_err(|e| Error::plugin(format!("failed to read entry: {}", e)))?;
                let name = entry.file_name();
                if is_atomic_stage_name(&name) {
                    continue;
                }
                let Some(metadata) = Self::read_entry_metadata(&entry)? else {
                    continue;
                };
                let name = name.to_string_lossy().to_string();
                let mode = if metadata.is_dir() { 0o755 } else { 0o644 };
                let mod_time = metadata
                    .modified()
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);

                files.push(FileInfo::new(
                    name,
                    metadata.len(),
                    mode,
                    mod_time,
                    metadata.is_dir(),
                ));
            }

            Ok(files)
        })
        .await?;
        Ok(crate::core::filesystem::apply_read_dir_options(
            entries, offset, limit, sort_by, sort_order,
        ))
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let local_path = self.resolve_path(path)?;
        let path = path.to_string();

        Self::run_blocking_fs(move || {
            // Get file metadata
            let metadata = fs::metadata(&local_path).map_err(|_| Error::NotFound(path.clone()))?;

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
        let old_local = physical_path(self.resolve_path(old_path)?, &self.base_path, false);
        let new_local = physical_path(self.resolve_path(new_path)?, &self.base_path, false);
        let _namespace = self
            .lock_legacy_paths(vec![(old_local.clone(), true), (new_local.clone(), true)])
            .await?;
        if _namespace.is_some() {
            Self::require_non_root_mutation(&self.base_path, &old_local)?;
            Self::require_non_root_mutation(&self.base_path, &new_local)?;
        }

        // Check if old path exists
        if !old_local.exists() {
            return Err(Error::NotFound(old_path.to_string()));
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
    }

    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        let src_local = physical_path(self.resolve_path(src_path)?, &self.base_path, false);
        let dst_local = physical_path(self.resolve_path(dst_path)?, &self.base_path, false);
        let _namespace = self
            .lock_legacy_paths(vec![(src_local.clone(), true), (dst_local.clone(), true)])
            .await?;
        if _namespace.is_some() {
            Self::require_non_root_mutation(&self.base_path, &src_local)?;
            Self::require_non_root_mutation(&self.base_path, &dst_local)?;
        }

        if !src_local.exists() {
            return Err(Error::NotFound(src_path.to_string()));
        }

        if src_local.is_dir() {
            return Err(Error::invalid_operation(
                "replace only supports files in localfs",
            ));
        }

        if dst_local.is_dir() {
            return Err(Error::IsADirectory(dst_path.to_string()));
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
    }

    async fn chmod(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = self.resolve_path(path)?;

        // Check if exists
        if !local_path.exists() {
            return Err(Error::NotFound(path.to_string()));
        }

        // Note: chmod is not fully implemented on all platforms
        // For now, just return success
        Ok(())
    }

    async fn ensure_parent_dirs(&self, path: &str, _mode: u32) -> Result<()> {
        let local_path = self.resolve_path(path)?;

        let base_path = self.base_path.clone();
        Self::run_blocking_fs(move || {
            let _namespace =
                lock_paths(&base_path, &[(&local_path, false)], Access::EnsureParents)?;
            if let Some(parent) = local_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    Error::plugin(format!("failed to create parent directories: {}", e))
                })?;
            }
            Ok(())
        })
        .await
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

        if !self.resolve_path(path)?.exists() {
            return Err(Error::NotFound(path.to_string()));
        }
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

        // Directory walking and file reads are blocking I/O.
        Self::run_blocking_fs(move || {
            let options = GrepOptions {
                recursive,
                case_insensitive,
                node_limit,
                exclude_path: exclude_owned.as_deref(),
                level_limit,
                before_context,
                after_context,
            };
            LocalFileSystem::grep_via_libs(
                base_path.as_path(),
                &path_owned,
                &pattern_owned,
                options,
            )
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

        Self::run_blocking_fs(move || {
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
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn record_mutation_excludes_same_name_but_not_another_task_in_the_same_parent() {
        use crate::core::AtomicWriteCondition::*;
        use std::sync::Arc;
        use std::time::Duration;

        let (dir, fs) = localfs();
        let fs = Arc::new(fs);
        let first = "/account/_system/tasks_bucketed/running/user/first.json";
        let second = "/account/_system/tasks_bucketed/running/user/second.json";
        let incoming = "/account/incoming.json";
        fs.ensure_parent_dirs(first, 0o755).await.unwrap();
        assert!(fs.write_atomic(first, b"original", Any).await.unwrap());
        fs.write(incoming, b"replacement", 0, WriteFlag::Create)
            .await
            .unwrap();
        let (_, stale) = fs.read_versioned(first).await.unwrap();
        let physical = dir.path().join(first.trim_start_matches('/'));
        let guard = lock_paths(dir.path(), &[(&physical, false)], Access::WriteVersioned).unwrap();
        let mut rename = tokio::spawn({
            let fs = fs.clone();
            async move { fs.rename(incoming, first).await }
        });
        let competing = tokio::time::timeout(Duration::from_millis(100), &mut rename).await;
        let independent = tokio::time::timeout(
            Duration::from_secs(2),
            fs.write_atomic(second, b"independent", Absent),
        )
        .await;
        drop(guard);
        assert!(
            competing.is_err(),
            "legacy rename bypassed same-record exclusion"
        );
        rename.await.unwrap().unwrap();
        assert!(independent
            .expect("unrelated record waited on the first record")
            .unwrap());
        assert!(!fs.remove_versioned(first, &stale).await.unwrap());
        assert_eq!(fs.read_versioned(first).await.unwrap().0, b"replacement");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ancestor_recreation_cannot_reuse_a_task_version_or_its_record_lock() {
        use crate::core::AtomicWriteCondition::Any;
        use std::sync::Arc;
        use std::time::Duration;

        let (dir, fs) = localfs();
        let fs = Arc::new(fs);
        let task = "/account/_system/tasks_bucketed/running/user/task.json";
        fs.ensure_parent_dirs(task, 0o755).await.unwrap();
        assert!(fs.write_atomic(task, b"same bytes", Any).await.unwrap());
        let (_, before) = fs.read_versioned(task).await.unwrap();
        let physical = dir.path().join(task.trim_start_matches('/'));
        let guard = lock_paths(dir.path(), &[(&physical, false)], Access::WriteVersioned).unwrap();
        let mut purge = tokio::spawn({
            let fs = fs.clone();
            async move { fs.remove_all("/account").await }
        });
        let blocked = tokio::time::timeout(Duration::from_millis(100), &mut purge).await;
        drop(guard);
        assert!(blocked.is_err(), "purge bypassed live descendant custody");
        purge.await.unwrap().unwrap();
        fs.ensure_parent_dirs(task, 0o755).await.unwrap();
        assert!(fs.write_atomic(task, b"same bytes", Any).await.unwrap());
        assert!(!fs.remove_versioned(task, &before).await.unwrap());
        assert_eq!(fs.read_versioned(task).await.unwrap().0, b"same bytes");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ordinary_resource_removal_does_not_block_another_accounts_tasks() {
        use crate::core::AtomicWriteCondition::*;
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let (_dir, fs) = localfs();
        let fs = Arc::new(fs);
        let resource = "/a/resources/large/old";
        let control = "/b/_system/tasks_bucketed/_gc/.control.json";
        let task = "/b/_system/tasks_bucketed/running/user/another.json";
        for path in [resource, control, task] {
            fs.ensure_parent_dirs(path, 0o755).await.unwrap();
            assert!(fs.write_atomic(path, b"original", Any).await.unwrap());
        }
        let (_, version) = fs.read_versioned(control).await.unwrap();
        let (entered, reached) = tokio::sync::oneshot::channel();
        let (release, paused) = mpsc::channel();
        let job = tokio::spawn({
            let fs = fs.clone();
            async move {
                fs.remove_all_with("/a", move |target| {
                    entered.send(()).unwrap();
                    paused.recv().unwrap();
                    fs::remove_dir_all(target)
                })
                .await
                .unwrap();
            }
        });
        reached.await.unwrap();
        let concurrent = tokio::time::timeout(Duration::from_secs(2), async {
            assert!(matches!(
                fs.mkdir("/b", 0o755).await,
                Err(Error::AlreadyExists(_))
            ));
            fs.mkdir("/new_account", 0o755).await.unwrap();
            assert_eq!(fs.read_versioned(task).await.unwrap().0, b"original");
            assert!(fs.write_atomic(task, b"updated", Any).await.unwrap());
            assert!(fs
                .write_atomic(control, b"renewed", Matches(&version))
                .await
                .unwrap());
        })
        .await;
        release.send(()).unwrap();
        job.await.unwrap();
        concurrent.expect("ordinary recursive deletion blocked an unrelated Task operation");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn recursive_cleanup_does_not_hold_the_namespace_lock() {
        use crate::core::AtomicWriteCondition::*;
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let (_dir, fs) = localfs();
        let fs = Arc::new(fs);
        let bucket = "/a/_system/tasks_bucketed/completed/20260101";
        let old = format!("{bucket}/old.json");
        let control = "/a/_system/tasks_bucketed/_gc/.control.json";
        let task = "/b/_system/tasks_bucketed/running/user/new.json";
        for path in [&*old, control, task] {
            fs.ensure_parent_dirs(path, 0o755).await.unwrap();
        }
        fs.write_atomic(&old, b"old", Any).await.unwrap();
        fs.write_atomic(control, b"held", Any).await.unwrap();
        let (_, version) = fs.read_versioned(control).await.unwrap();

        let (entered, reached) = tokio::sync::oneshot::channel();
        let (release, paused) = mpsc::channel();
        let job = tokio::spawn({
            let fs = fs.clone();
            async move {
                fs.remove_all_with(bucket, move |detached| {
                    entered.send(()).unwrap();
                    paused.recv().unwrap();
                    fs::remove_dir_all(detached)
                })
                .await
                .unwrap();
            }
        });
        reached.await.unwrap();
        let concurrent = tokio::time::timeout(Duration::from_secs(2), async {
            assert!(fs
                .write_atomic(control, b"renewed", Matches(&version))
                .await
                .unwrap());
            assert!(fs.write_atomic(task, b"published", Absent).await.unwrap());
            assert!(matches!(
                fs.read_versioned(&old).await,
                Err(Error::NotFound(_))
            ));
            assert!(matches!(
                fs.recover_directory_removals("/a/_system/tasks_bucketed/completed")
                    .await,
                Err(Error::WouldBlock(_))
            ));
            let page = fs
                .glob_directory("/", "**", true, None, None, None)
                .await
                .unwrap();
            assert!(page.entries.iter().all(|entry| entry.name != "old.json"));
            fs.ensure_parent_dirs(&old, 0o755).await.unwrap();
            assert!(fs.write_atomic(&old, b"replacement", Absent).await.unwrap());
        })
        .await;
        release.send(()).unwrap();
        job.await.unwrap();
        concurrent.expect("physical recursive cleanup blocked the lease renewal or Task write");
        assert_eq!(fs.read_versioned(&old).await.unwrap().0, b"replacement");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recursive_cleanup_failure_is_recovered_without_touching_recreated_bucket() {
        use crate::core::AtomicWriteCondition::Any;

        let (dir, fs) = localfs();
        let status = "/account/_system/tasks_bucketed/completed";
        let bucket = format!("{status}/20260101");
        let path = format!("{bucket}/task");
        let error = {
            fs.ensure_parent_dirs(&path, 0o755).await.unwrap();
            fs.write_atomic(&path, b"old", Any).await.unwrap();
            fs.remove_all_with(&bucket, |_| {
                Err(io::Error::from(ErrorKind::PermissionDenied))
            })
            .await
            .unwrap_err()
        };
        assert!(error.to_string().contains("failed to remove detached tree"));
        assert!(matches!(
            fs.read_versioned(&path).await,
            Err(Error::NotFound(_))
        ));
        fs.ensure_parent_dirs(&path, 0o755).await.unwrap();
        fs.write_atomic(&path, b"replacement", Any).await.unwrap();
        drop(fs);
        let restarted = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(
            restarted
                .recover_directory_removals("/account/_system/tasks_bucketed/failed")
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            restarted.recover_directory_removals(status).await.unwrap(),
            1
        );
        assert_eq!(
            restarted.recover_directory_removals(status).await.unwrap(),
            0
        );
        assert_eq!(
            restarted.read_versioned(&path).await.unwrap().0,
            b"replacement"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interrupted_recursive_cleanup_is_recoverable_after_restart() {
        use crate::core::AtomicWriteCondition::Any;

        let (dir, fs) = localfs();
        let status = "/_system/tasks_bucketed/failed";
        let bucket = format!("{status}/20260101");
        let path = format!("{bucket}/task");
        fs.ensure_parent_dirs(&path, 0o755).await.unwrap();
        fs.write_atomic(&path, b"old", Any).await.unwrap();
        let error = fs
            .remove_all_with(&bucket, |_| panic!("interrupt after durable detach"))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("interrupt after durable detach"));
        drop(fs);
        let restarted = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(
            restarted.recover_directory_removals(status).await.unwrap(),
            1
        );
        assert!(restarted
            .read_dir(status, None, None, None, None)
            .await
            .unwrap()
            .is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ordinary_and_bucketed_deletions_do_not_require_writable_mount_root() {
        use crate::core::AtomicWriteCondition::Any;
        use std::os::unix::fs::PermissionsExt;

        let (dir, fs) = localfs();
        let ordinary = "/legacy/dir/task";
        let bucket = "/account/_system/tasks_bucketed/completed/20260101/task";
        for path in [ordinary, bucket] {
            fs.ensure_parent_dirs(path, 0o755).await.unwrap();
            fs.write_atomic(path, b"remove", Any).await.unwrap();
        }
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let legacy_result = fs.remove_all("/legacy/dir").await;
        let gc_result = fs
            .remove_all("/account/_system/tasks_bucketed/completed/20260101")
            .await;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        legacy_result.unwrap();
        gc_result.unwrap();
        for path in [ordinary, bucket] {
            assert!(matches!(
                fs.read_versioned(path).await,
                Err(Error::NotFound(_))
            ));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recursive_remove_of_mount_root_clears_contents_without_losing_anchor() {
        use crate::core::AtomicWriteCondition::Any;
        use std::os::unix::fs::MetadataExt;

        let (dir, fs) = localfs();
        let inode = dir.path().metadata().unwrap().ino();
        fs.ensure_parent_dirs("/some/deep/path", 0o755)
            .await
            .unwrap();
        fs.write_atomic("/some/deep/path", b"clear", Any)
            .await
            .unwrap();
        fs.remove_all("/").await.unwrap();
        assert!(fs
            .read_dir("/", None, None, None, None)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(dir.path().metadata().unwrap().ino(), inode);
        assert!(fs.write_atomic("/new", b"writable", Any).await.unwrap());
    }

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

    #[test]
    fn test_listing_skips_entry_removed_after_readdir() {
        let dir = TempDir::new().unwrap();
        write_file(dir.path(), ".path.ovlock", "lock");
        let entry = fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap();
        fs::remove_file(entry.path()).unwrap();

        assert!(LocalFileSystem::read_entry_metadata(&entry)
            .unwrap()
            .is_none());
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
        write_file(dir.path(), "a.txt", "hit\none\ntwo\nhit\nthree\n");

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
            config_params: vec![ConfigParameter {
                name: "local_dir".to_string(),
                param_type: "string".to_string(),
                required: true,
                default: None,
                description: "Local directory path to expose (must exist)".to_string(),
            }],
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
                crate::core::types::ConfigValue::String(s) => Some(s),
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

        Ok(())
    }

    async fn initialize(&self, config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        // Parse configuration
        let local_dir = config
            .params
            .get("local_dir")
            .and_then(|v| match v {
                crate::core::types::ConfigValue::String(s) => Some(s),
                _ => None,
            })
            .ok_or_else(|| Error::plugin("local_dir is required".to_string()))?;

        let fs = LocalFileSystem::new(local_dir)?;
        Ok(Box::new(fs))
    }

    fn config_params(&self) -> &[ConfigParameter] {
        &self.config_params
    }
}
