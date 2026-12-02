//! Directory custody and stable record locks for LocalFS mutations.

use super::{Error, ErrorKind, LocalFileSystem, Path, PathBuf, Result};
use std::fs;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Access {
    Legacy,
    ReadVersioned,
    WriteVersioned,
    Tree,
    Scan,
    EnsureParents,
    MakeDirectory,
}

/// Resolve existing parent aliases before choosing directory and record locks.
pub(super) fn physical_path(path: PathBuf, base: &Path, follow_file: bool) -> PathBuf {
    if path == base {
        return path;
    }
    if follow_file {
        if let Ok(physical) = fs::canonicalize(&path) {
            return physical;
        }
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => fs::canonicalize(parent)
            .map(|parent| parent.join(name))
            .unwrap_or(path),
        _ => path,
    }
}

/// Lock the affected directory branches before locking individual record names.
/// Parents precede descendants; paths and offsets at the same layer are ordered.
/// An unrelated mount-root flock is never acquired by a nested operation.
pub(super) fn lock_paths(
    base: &Path,
    targets: &[(&Path, bool)],
    access: Access,
) -> Result<Option<Vec<fs::File>>> {
    #[cfg(unix)]
    return lock_unix(base, targets, access);
    #[cfg(not(unix))]
    {
        let _ = (base, targets);
        if matches!(
            access,
            Access::ReadVersioned | Access::WriteVersioned | Access::Tree | Access::Scan
        ) {
            return Err(Error::NotSupported(
                "LocalFS versioned I/O requires Unix directory locking".into(),
            ));
        }
        Ok(None)
    }
}

#[cfg(unix)]
fn task_record(base: &Path, path: &Path) -> bool {
    let Ok(path) = path.strip_prefix(base) else {
        return false;
    };
    let parts: Vec<_> = path.iter().collect();
    let tail = match parts.as_slice() {
        [system, tasks, tail @ ..] if *system == "_system" && *tasks == "tasks_bucketed" => tail,
        [_, system, tasks, tail @ ..] if *system == "_system" && *tasks == "tasks_bucketed" => tail,
        _ => return false,
    };
    match tail {
        [kind, _, _] if *kind == "running" => true,
        [kind, day, _, _] if *kind == "completed" || *kind == "failed" => day
            .to_str()
            .is_some_and(|date| LocalFileSystem::is_bucket_date(date.as_bytes())),
        [kind, name] if *kind == "_gc" && *name == ".control.json" => true,
        _ => false,
    }
}

#[cfg(target_os = "linux")]
fn record_table(parent: &Path) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    parent.join(std::ffi::OsStr::from_bytes(b".ragfs.atomic.\xffrecords"))
}

#[cfg(target_os = "linux")]
fn record_offset(path: &Path) -> i64 {
    use std::os::unix::ffi::OsStrExt;
    use xxhash_rust::xxh3::xxh3_64;
    (xxh3_64(path.file_name().expect("record has basename").as_bytes()) & ((i64::MAX as u64) >> 1))
        as i64
}

#[cfg(target_os = "linux")]
fn lock_record(table: &Path, offset: i64, read: bool) -> Result<fs::File> {
    use std::os::fd::AsRawFd;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(!read)
        .create(!read)
        .truncate(false)
        .open(table)?;
    // fcntl's OFD locks are attached to this open file description, not the process.
    // The one-byte ranges need not exist physically; the table stays a zero-byte file.
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = if read { libc::F_RDLCK } else { libc::F_WRLCK } as _;
    lock.l_whence = libc::SEEK_SET as _;
    lock.l_start = offset as _;
    lock.l_len = 1;
    loop {
        // SAFETY: file owns a live descriptor and lock is an initialized flock.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLKW, &lock) } == 0 {
            return Ok(file);
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != ErrorKind::Interrupted {
            return Err(error.into());
        }
    }
}

#[cfg(unix)]
fn lock_unix(
    base: &Path,
    targets: &[(&Path, bool)],
    access: Access,
) -> Result<Option<Vec<fs::File>>> {
    use std::collections::{BTreeMap, BTreeSet};

    let strict = matches!(
        access,
        Access::ReadVersioned | Access::WriteVersioned | Access::Tree | Access::Scan
    ) || targets.iter().any(|(path, _)| task_record(base, path));
    loop {
        let mut directories = BTreeMap::<PathBuf, bool>::new();
        let mut pinned = BTreeSet::<PathBuf>::new();
        #[cfg(target_os = "linux")]
        let mut records = BTreeMap::new();
        let moving_directory = targets.len() == 2 && is_directory(targets[0].0);
        for (index, &(path, lock_directory)) in targets.iter().enumerate() {
            if !path.starts_with(base) {
                if strict {
                    return Err(Error::invalid_path(path.display().to_string()));
                }
                continue;
            }
            let wants_version = matches!(access, Access::ReadVersioned | Access::WriteVersioned);
            let scoped = task_record(base, path);
            let pinned_directory = lock_directory && is_directory(path);
            if path != base {
                let parent = path.parent().expect("mounted descendants have parents");
                #[cfg(target_os = "linux")]
                let ranged = scoped
                    && matches!(
                        access,
                        Access::Legacy | Access::ReadVersioned | Access::WriteVersioned
                    )
                    && (access != Access::ReadVersioned || record_table(parent).exists());
                #[cfg(not(target_os = "linux"))]
                let ranged = false;
                // Directory entries may be added only while excluding mutations that saw
                // a non-directory at that name. File moves do not take this wider guard.
                let adds_directory = access == Access::MakeDirectory
                    || (moving_directory && index == 1 && !is_directory(path));
                let exclusive_parent = (wants_version && !ranged) || adds_directory;
                // A pinned direct-child directory already owns its own namespace entry.
                // Never hold the mount root during recursive cleanup of an account.
                if parent != base || !pinned_directory || exclusive_parent {
                    *directories.entry(parent.to_path_buf()).or_default() |= exclusive_parent;
                }
                for directory in parent
                    .ancestors()
                    .take_while(|directory| *directory != base)
                {
                    if let Some(ancestor) = directory
                        .parent()
                        .filter(|ancestor| ancestor.starts_with(base))
                    {
                        if access == Access::EnsureParents && !directory.exists() {
                            directories.insert(ancestor.to_path_buf(), true);
                        } else if ancestor != base {
                            directories.entry(ancestor.to_path_buf()).or_default();
                        }
                    }
                }
                #[cfg(target_os = "linux")]
                if ranged {
                    records.insert(
                        (record_table(parent), record_offset(path)),
                        access == Access::ReadVersioned,
                    );
                }
                #[cfg(not(target_os = "linux"))]
                let _ = scoped;
            }
            if pinned_directory {
                directories.insert(path.to_path_buf(), true);
                pinned.insert(path.to_path_buf());
            }
        }
        let mut guards = Vec::with_capacity(directories.len());
        let mut retry = false;
        for (directory, exclusive) in &directories {
            let file = match fs::File::open(directory) {
                Ok(file) => file,
                Err(error)
                    if error.kind() == ErrorKind::NotFound && access == Access::EnsureParents =>
                {
                    continue
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(Error::not_found(directory.display().to_string()))
                }
                // Legacy I/O only needed search/write rights, without directory listing.
                // Keep guarding the other branches; versioned I/O never skips custody.
                Err(error) if !strict && error.kind() == ErrorKind::PermissionDenied => continue,
                Err(error) => return Err(error.into()),
            };
            match if *exclusive {
                file.lock()
            } else {
                file.lock_shared()
            } {
                Ok(()) => {}
                Err(error) if !strict && error.kind() == ErrorKind::Unsupported => continue,
                Err(error) => return Err(error.into()),
            }
            if (pinned.contains(directory) && !file.metadata()?.is_dir())
                || !LocalFileSystem::open_file_matches_path(&file, directory)?
            {
                retry = true;
                break;
            }
            guards.push(file);
        }
        if retry
            || targets.iter().any(|(path, lock_directory)| {
                *lock_directory && !directories.contains_key(*path) && is_directory(path)
            })
        {
            continue;
        }
        #[cfg(target_os = "linux")]
        for ((table, offset), read) in records {
            // Missing record reads must not create folders or lock tables. The directory
            // guard still excludes destructive ancestor replacement while opening a body.
            match lock_record(&table, offset, read) {
                Ok(file) => guards.push(file),
                Err(Error::Io(error)) if read && error.kind() == ErrorKind::NotFound => {
                    retry = true;
                    break;
                }
                Err(error) => return Err(error),
            }
        }
        if !retry {
            return Ok(Some(guards));
        }
    }
}

#[cfg(unix)]
fn is_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}
