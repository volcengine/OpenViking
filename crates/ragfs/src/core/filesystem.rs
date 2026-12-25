//! FileSystem trait definition
//!
//! This module defines the core FileSystem trait that all filesystem implementations
//! must implement. This provides a unified interface for file operations across
//! different storage backends.

use async_trait::async_trait;
use grep_matcher::Matcher;
use grep_regex::RegexMatcher;
use regex::Regex;
use std::any::Any;
use std::cmp::Ordering;
use std::path::{Component, Path};
use std::sync::Arc;

use super::errors::{Error, Result};
use super::glob::{compare_rel_paths, decode_offset_token, encode_offset_token, PreparedGlob};
use super::internal_names::is_hidden_internal_name;
use super::types::{
    FileInfo, GlobEntry, GlobPage, GrepContentCallback, GrepFilesResult, GrepMatch, GrepOptions,
    GrepResult, ListSortBy, SortOrder, TreeEntry, WriteFlag,
};
use crate::shape::SHAPE_MANIFEST_PATH;

/// Reject virtual paths that can escape a mounted backend lexically.
pub(crate) fn validate_virtual_path(path: &str) -> Result<()> {
    if Path::new(path)
        .components()
        .any(|component| matches!(component, Component::ParentDir | Component::Prefix(_)))
    {
        return Err(Error::invalid_path(path));
    }
    Ok(())
}

/// Normalize a path for prefix comparisons.
///
/// - Keeps "/" as-is.
/// - Strips trailing slashes for non-root paths (so "/a" and "/a/" behave the same).
pub(crate) fn normalize_prefix_path(path: &str) -> String {
    if path == "/" {
        "/".to_string()
    } else {
        path.trim_end_matches('/').to_string()
    }
}

/// Compare listing names case-insensitively, with the original name as tie-breaker.
pub(crate) fn compare_listing_names(a: &str, b: &str) -> Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| a.cmp(b))
}

/// Sort listing entries with directories first, then case-insensitive name.
pub(crate) fn sort_directory_entries(entries: &mut [FileInfo]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| compare_listing_names(&a.name, &b.name))
    });
}

/// Sort entries by `sort_by` and `sort_order`, keeping directories before files.
///
/// Returns through the mutable `entries` slice.
pub(crate) fn sort_directory_entries_by(
    entries: &mut [FileInfo],
    sort_by: Option<ListSortBy>,
    sort_order: Option<SortOrder>,
) {
    let Some(sort_by) = sort_by else {
        return;
    };
    let descending = matches!(sort_order, Some(SortOrder::Desc));
    entries.sort_by(|a, b| {
        let group_order = b.is_dir.cmp(&a.is_dir);
        if group_order != Ordering::Equal {
            return group_order;
        }
        match sort_by {
            ListSortBy::Name => {
                let order = compare_listing_names(&a.name, &b.name);
                if descending {
                    order.reverse()
                } else {
                    order
                }
            }
            ListSortBy::Mtime => {
                let order = a.mod_time.cmp(&b.mod_time);
                let order = if descending { order.reverse() } else { order };
                order.then_with(|| compare_listing_names(&a.name, &b.name))
            }
        }
    });
}

/// Consume `entries` and return the range selected by `offset` and `limit`.
pub(crate) fn paginate_entries<T>(
    entries: Vec<T>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Vec<T> {
    entries
        .into_iter()
        .skip(offset.unwrap_or(0))
        .take(limit.unwrap_or(usize::MAX))
        .collect()
}

/// Apply the requested sorting and pagination options and return the selected entries.
pub(crate) fn apply_read_dir_options(
    mut entries: Vec<FileInfo>,
    offset: Option<usize>,
    limit: Option<usize>,
    sort_by: Option<ListSortBy>,
    sort_order: Option<SortOrder>,
) -> Vec<FileInfo> {
    if sort_by.is_some() {
        sort_directory_entries_by(&mut entries, sort_by, sort_order);
    } else {
        sort_directory_entries(&mut entries);
    }
    paginate_entries(entries, offset, limit)
}

/// Check whether `path` is under `exclude_path` (including itself).
pub(crate) fn is_excluded_path(path: &str, exclude_path: &str) -> bool {
    if exclude_path == "/" {
        return true;
    }

    path == exclude_path
        || path
            .strip_prefix(exclude_path)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

/// Return true for internal files whose content is not user search data.
pub(crate) fn is_internal_grep_name(name: &str) -> bool {
    name == SHAPE_MANIFEST_PATH.trim_start_matches('/') || is_hidden_internal_name(name)
}

/// Convert an absolute/plugin path to a query-root-relative grep match path.
///
/// Contract:
/// - "." means query root itself.
/// - otherwise returns a relative path without leading "/".
pub(crate) fn relative_match_file(query_root: &str, path: &str) -> String {
    let base = normalize_prefix_path(query_root);
    if path == base {
        return ".".to_string();
    }

    if base == "/" {
        return path.trim_start_matches('/').to_string();
    }

    match path.strip_prefix(&base) {
        Some(rest) => {
            let rel = rest.trim_start_matches('/');
            if rel.is_empty() {
                ".".to_string()
            } else {
                rel.to_string()
            }
        }
        None => path.trim_start_matches('/').to_string(),
    }
}

/// Compute depth from a query-root-relative path.
///
/// - "." and "" => 0
/// - "a/b" => 2
pub(crate) fn relative_depth(rel: &str) -> usize {
    if rel.is_empty() || rel == "." {
        0
    } else {
        rel.split('/').filter(|p| !p.is_empty()).count()
    }
}

/// Compile a grep pattern into a `Regex`, applying the case-insensitive `(?i)` prefix.
///
/// Used by the binding for matching already-read text.
pub fn compile_grep_regex(pattern: &str, case_insensitive: bool) -> Result<Regex> {
    let regex_pattern = if case_insensitive {
        format!("(?i){}", pattern)
    } else {
        pattern.to_string()
    };
    Regex::new(&regex_pattern)
        .map_err(|e| Error::invalid_operation(format!("Invalid regex pattern: {}", e)))
}

/// Apply content callbacks in order and match lines for a single file's bytes.
pub(crate) fn grep_content_bytes(
    matcher: &RegexMatcher,
    callback_path: &str,
    rel_file: String,
    mut content: Vec<u8>,
    callbacks: &[GrepContentCallback],
    limit: usize,
    context: (usize, usize),
) -> Result<Vec<GrepMatch>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    for callback in callbacks {
        content = callback(callback_path, content)?;
    }

    let text = String::from_utf8_lossy(&content);
    let lines: Vec<_> = text.lines().collect();
    let (before, after) = context;
    Ok(lines
        .iter()
        .enumerate()
        .filter(|(_, line)| matcher.is_match(line.as_bytes()).unwrap_or(false))
        .take(limit)
        .map(|(index, _)| {
            GrepMatch::from_lines(rel_file.clone(), content.len() as u64, &lines, index, before, after)
        })
        .collect())
}

/// Match decoded candidate text as Python's str.splitlines() did before native scanning.
pub(crate) fn grep_candidate_bytes(
    matcher: &Regex,
    callback_path: &str,
    file: &str,
    mut content: Vec<u8>,
    options: GrepOptions<'_>,
    limit: usize,
) -> Result<Vec<GrepMatch>> {
    for decrypt in options.candidate_decrypt {
        let Some(plaintext) = options.read_or_skip(decrypt(callback_path, content))? else {
            return Ok(Vec::new());
        };
        content = plaintext;
    }
    for callback in options.content_callbacks {
        content = callback(callback_path, content)?;
    }
    let text = String::from_utf8_lossy(&content);
    let mut lines = Vec::new();
    let mut start = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((end, ch)) = chars.next() {
        if matches!(ch, '\n' | '\r' | '\x0b' | '\x0c' | '\x1c'..='\x1e' | '\u{85}' | '\u{2028}' | '\u{2029}') {
            lines.push(&text[start..end]);
            start = if ch == '\r' && chars.next_if(|(_, next)| *next == '\n').is_some() {
                end + 2
            } else {
                end + ch.len_utf8()
            };
        }
    }
    if start < text.len() {
        lines.push(&text[start..]);
    }
    Ok(lines.iter().enumerate()
        .filter(|(_, line)| matcher.is_match(line))
        .take(limit)
        .map(|(index, _)| GrepMatch::from_lines(
            file.to_owned(), content.len() as u64, &lines, index,
            options.before_context, options.after_context,
        ))
        .collect())
}

pub(crate) async fn grep_candidate_file(
    fs: &(impl FileSystem + ?Sized),
    path: &str,
    matcher: &Regex,
    options: GrepOptions<'_>,
) -> Result<GrepResult> {
    let Some(content) = options.read_or_skip(fs.read(path, 0, 0).await)? else {
        return Ok(GrepResult::new());
    };
    let matcher = matcher.clone();
    let path = path.to_string();
    let callbacks = options.content_callbacks.to_vec();
    let decrypt = options.candidate_decrypt.to_vec();
    let owned = GrepOptions {
        content_callbacks: &[],
        candidate_pattern: None,
        candidate_decrypt: &[],
        exclude_path: None,
        ..options
    };
    tokio::task::spawn_blocking(move || {
        let options = GrepOptions {
            content_callbacks: &callbacks,
            candidate_decrypt: &decrypt,
            ..owned
        };
        let limit = options.node_limit.unwrap_or(usize::MAX);
        let matches = grep_candidate_bytes(&matcher, &path, ".", content, options, limit)?;
        Ok(GrepResult { count: matches.len(), matches })
    })
    .await
    .map_err(|err| Error::internal(format!("grep candidate worker failed: {err}")))?
}

/// Read one file from `fs`, apply any content callbacks off the async worker, and return matches.
pub(crate) async fn grep_file_content(
    fs: &(impl FileSystem + ?Sized),
    base_path: &str,
    path: &str,
    matcher: &RegexMatcher,
    options: GrepOptions<'_>,
    limit: usize,
) -> Result<Vec<GrepMatch>> {
    let limit = if options.files_with_matches { limit.min(1) } else { limit };
    if limit == 0 {
        return Ok(Vec::new());
    }
    if !options.content_callbacks.is_empty()
        && is_internal_grep_name(path.rsplit('/').next().unwrap_or(path))
    {
        return Ok(Vec::new());
    }

    let Some(content) = options.read_or_skip(fs.read(path, 0, 0).await)? else {
        return Ok(Vec::new());
    };
    let rel_file = relative_match_file(base_path, path);
    let context = if options.files_with_matches {
        (0, 0)
    } else {
        (options.before_context, options.after_context)
    };
    if options.content_callbacks.is_empty() {
        return grep_content_bytes(matcher, path, rel_file, content, &[], limit, context);
    }

    let matcher = matcher.clone();
    let callback_path = path.to_string();
    let callbacks = options.content_callbacks.to_vec();
    tokio::task::spawn_blocking(move || {
        grep_content_bytes(&matcher, &callback_path, rel_file, content, &callbacks, limit, context)
    })
    .await
    .map_err(|err| Error::internal(format!("grep content callback worker failed: {err}")))?
}


/// Core filesystem abstraction trait
///
/// All filesystem plugins must implement this trait to provide file operations.
/// All methods are async to support I/O-bound operations efficiently.
#[async_trait]
pub trait FileSystem: Send + Sync + Any {
    /// Create an empty file at the specified path
    ///
    /// # Arguments
    /// * `path` - The path where the file should be created
    ///
    /// # Errors
    /// * `Error::AlreadyExists` - If a file already exists at the path
    /// * `Error::NotFound` - If the parent directory doesn't exist
    /// * `Error::PermissionDenied` - If permission is denied
    async fn create(&self, path: &str) -> Result<()>;

    /// Create a directory at the specified path
    ///
    /// # Arguments
    /// * `path` - The path where the directory should be created
    /// * `mode` - Unix-style permissions (e.g., 0o755)
    ///
    /// # Errors
    /// * `Error::AlreadyExists` - If a directory already exists at the path
    /// * `Error::NotFound` - If the parent directory doesn't exist
    async fn mkdir(&self, path: &str, mode: u32) -> Result<()>;

    /// Remove a file at the specified path
    ///
    /// # Arguments
    /// * `path` - The path of the file to remove
    ///
    /// # Errors
    /// * `Error::NotFound` - If the file doesn't exist
    /// * `Error::IsADirectory` - If the path points to a directory
    async fn remove(&self, path: &str) -> Result<()>;

    /// Recursively remove a file or directory
    ///
    /// # Arguments
    /// * `path` - The path to remove
    ///
    /// # Errors
    /// * `Error::NotFound` - If the path doesn't exist
    async fn remove_all(&self, path: &str) -> Result<()>;

    /// Read file contents
    ///
    /// # Arguments
    /// * `path` - The path of the file to read
    /// * `offset` - Byte offset to start reading from
    /// * `size` - Number of bytes to read (0 means read all)
    ///
    /// # Returns
    /// The file contents as a byte vector
    ///
    /// # Errors
    /// * `Error::NotFound` - If the file doesn't exist
    /// * `Error::IsADirectory` - If the path points to a directory
    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>>;

    /// Write data to a file
    ///
    /// # Arguments
    /// * `path` - The path of the file to write
    /// * `data` - The data to write
    /// * `offset` - Byte offset to start writing at
    /// * `flags` - Write flags (create, append, truncate, etc.)
    ///
    /// # Returns
    /// The number of bytes written
    ///
    /// # Errors
    /// * `Error::NotFound` - If the file doesn't exist and Create flag not set
    /// * `Error::IsADirectory` - If the path points to a directory
    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64>;

    /// Replace a file only when its full current content equals `expected`.
    ///
    /// # Arguments
    /// * `path` - The path of the file to replace
    /// * `expected` - Exact current file content required for the replacement
    /// * `new_data` - New full file content
    ///
    /// # Returns
    /// `true` when replaced, `false` when the file is missing or no longer matches.
    ///
    /// # Errors
    /// Returns `Error::InvalidOperation` when the backend cannot provide a native
    /// compare-and-write operation.
    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let _ = (expected, new_data);
        Err(Error::invalid_operation(format!(
            "compare_and_write is not supported: {}",
            path
        )))
    }

    /// Remove a file only when its full current content equals `expected`.
    ///
    /// # Arguments
    /// * `path` - The path of the file to remove
    /// * `expected` - Exact current file content required for removal
    ///
    /// # Returns
    /// `true` when removed, `false` when the file is missing or no longer matches.
    ///
    /// # Errors
    /// Returns `Error::InvalidOperation` when the backend cannot provide a native
    /// compare-and-remove operation.
    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let _ = expected;
        Err(Error::invalid_operation(format!(
            "compare_and_remove is not supported: {}",
            path
        )))
    }

    /// List directory contents
    ///
    /// # Arguments
    /// * `path` - The path of the directory to list
    /// * `offset` - Number of sorted entries to skip
    /// * `limit` - Maximum number of entries to return
    /// * `sort_by` - Optional field used to sort entries
    /// * `sort_order` - Optional sort direction
    ///
    /// # Returns
    /// A vector of FileInfo for each entry in the directory
    ///
    /// # Errors
    /// * `Error::NotFound` - If the directory doesn't exist
    /// * `Error::NotADirectory` - If the path is not a directory
    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<ListSortBy>,
        sort_order: Option<SortOrder>,
    ) -> Result<Vec<FileInfo>>;

    /// List directory contents without public internal-name filtering.
    ///
    /// # Arguments
    /// * `path` - The directory path to list
    ///
    /// # Returns
    /// Raw directory entries visible to filesystem internals.
    async fn read_internal_dir(&self, path: &str) -> Result<Vec<FileInfo>> {
        self.read_dir(path, None, None, None, None).await
    }

    /// Get file or directory metadata
    ///
    /// # Arguments
    /// * `path` - The path to get metadata for
    ///
    /// # Returns
    /// FileInfo containing metadata
    ///
    /// # Errors
    /// * `Error::NotFound` - If the path doesn't exist
    async fn stat(&self, path: &str) -> Result<FileInfo>;

    /// Rename/move a file or directory
    ///
    /// # Arguments
    /// * `old_path` - The current path
    /// * `new_path` - The new path
    ///
    /// # Errors
    /// * `Error::NotFound` - If old_path doesn't exist
    /// * `Error::AlreadyExists` - If new_path already exists
    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()>;

    /// Replace a file by moving `src_path` onto `dst_path`, consuming the source.
    ///
    /// Unlike `rename`, this operation allows `dst_path` to already exist.
    /// Backends that cannot provide replace semantics should override this
    /// method only when support is available; the default returns
    /// `Error::InvalidOperation`.
    async fn replace(&self, src_path: &str, dst_path: &str) -> Result<()> {
        Err(Error::invalid_operation(format!(
            "replace is not supported: {} -> {}",
            src_path, dst_path
        )))
    }

    /// Change file permissions
    ///
    /// # Arguments
    /// * `path` - The path of the file
    /// * `mode` - New Unix-style permissions
    ///
    /// # Errors
    /// * `Error::NotFound` - If the path doesn't exist
    async fn chmod(&self, path: &str, mode: u32) -> Result<()>;

    /// Truncate a file to a specified size
    ///
    /// # Arguments
    /// * `path` - The path of the file
    /// * `size` - The new size in bytes
    ///
    /// # Errors
    /// * `Error::NotFound` - If the file doesn't exist
    /// * `Error::IsADirectory` - If the path points to a directory
    async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        // Default implementation: read, resize, write back
        let mut data = self.read(path, 0, 0).await?;
        data.resize(size as usize, 0);
        self.write(path, &data, 0, WriteFlag::Truncate).await?;
        Ok(())
    }

    /// Check if a path exists
    ///
    /// # Arguments
    /// * `path` - The path to check
    ///
    /// # Returns
    /// true if the path exists, false otherwise
    async fn exists(&self, path: &str) -> bool {
        self.stat(path).await.is_ok()
    }

    /// Search for a pattern in files using regular expressions
    ///
    /// This is the default implementation that recursively searches files
    /// and matches lines against the provided pattern. Plugins can override
    /// this method to provide more efficient implementations.
    ///
    /// # Arguments
    /// * `path` - The path to search (file or directory)
    /// * `pattern` - The regular expression pattern to search for
    /// * `options` - Search behavior and result limits
    ///
    /// # Returns
    /// A GrepResult containing all matches found
    ///
    /// # Errors
    /// * `Error::NotFound` - If the path doesn't exist
    /// * `Error::InvalidOperation` - If the pattern is invalid for line matching
    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        if let Some(matcher) = options.candidate_pattern {
            return grep_candidate_file(self, path, matcher, options).await;
        }
        let re = if options.case_insensitive {
            RegexMatcher::new_line_matcher(&format!("(?i){}", pattern))
        } else {
            RegexMatcher::new_line_matcher(pattern)
        }
        .map_err(|e| Error::invalid_operation(format!("Invalid regex pattern: {}", e)))?;

        let mut result = GrepResult::new();
        let normalized_path = normalize_prefix_path(path);
        let normalized_exclude = options.exclude_path.map(normalize_prefix_path);
        let normalized_options = GrepOptions {
            exclude_path: normalized_exclude.as_deref(),
            ..options
        };

        self.grep_internal(
            normalized_path.as_str(),
            normalized_path.as_str(),
            &re,
            normalized_options,
            &mut result,
        )
        .await?;

        Ok(result)
    }

    /// Search only the supplied files and report full input paths.
    /// The default implementation scans in input order. Mount-aware implementations
    /// may submit parallel results in completion order.
    ///
    /// Serial scans delegate to each backend's single-file grep. Mount-aware parallel
    /// scans use the LocalFS directory grep switch and the same content transformations.
    /// Already-started scans settle before returning.
    /// Recursive and depth options do not apply to an explicit file list.
    async fn grep_files(
        self: Arc<Self>,
        paths: &[String],
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepFilesResult> {
        super::grep::grep_files(self.as_ref(), None, paths, pattern, options).await
    }

    /// Internal recursive grep helper
    async fn grep_internal(
        &self,
        base_path: &str,
        current_path: &str,
        re: &RegexMatcher,
        options: GrepOptions<'_>,
        result: &mut GrepResult,
    ) -> Result<()> {
        if options
            .node_limit
            .is_some_and(|limit| result.count >= limit)
        {
            return Ok(());
        }

        if let Some(exclude) = options.exclude_path {
            if is_excluded_path(current_path, exclude) {
                return Ok(());
            }
        }

        let Some(stat) = options.read_or_skip(self.stat(current_path).await)? else {
            return Ok(());
        };

        if stat.is_dir {
            if !options.recursive && current_path != base_path {
                return Ok(());
            }

            if let Some(limit) = options.level_limit {
                let rel = relative_match_file(base_path, current_path);
                let depth = relative_depth(&rel);
                // Directories at depth >= limit cannot contain files within the limit.
                if depth >= limit {
                    return Ok(());
                }
            }

            let entries = self.read_dir(current_path, None, None, None, None).await?;

            for entry in entries {
                if options
                    .node_limit
                    .is_some_and(|limit| result.count >= limit)
                {
                    break;
                }

                let entry_path = if current_path == "/" {
                    format!("/{}", entry.name)
                } else {
                    format!("{}/{}", current_path, entry.name)
                };

                self.grep_internal(base_path, &entry_path, re, options, result)
                    .await?;
            }
        } else {
            if let Some(limit) = options.level_limit {
                let rel = relative_match_file(base_path, current_path);
                let depth = relative_depth(&rel);
                if depth > limit {
                    return Ok(());
                }
            }

            self.grep_file(base_path, current_path, re, options, result)
                .await?;
        }

        Ok(())
    }

    /// Grep a single file
    async fn grep_file(
        &self,
        base_path: &str,
        path: &str,
        re: &RegexMatcher,
        options: GrepOptions<'_>,
        result: &mut GrepResult,
    ) -> Result<()> {
        let remaining = options
            .node_limit
            .map_or(usize::MAX, |limit| limit.saturating_sub(result.count));
        let matches = grep_file_content(self, base_path, path, re, options, remaining).await?;
        result.count += matches.len();
        result.matches.extend(matches);
        Ok(())
    }

    /// Recursively traverse a directory tree, returning a flat list of TreeEntry nodes.
    ///
    /// This is the public entry point. The default implementation uses recursive
    /// `read_dir()` calls. Plugins (e.g. s3fs) may override this for better performance.
    ///
    /// # Arguments
    /// * `path` - The root path of the traversal
    /// * `show_hidden` - Whether to include hidden files (names starting with `.`)
    /// * `node_limit` - Maximum number of nodes to return (None means no limit)
    /// * `level_limit` - Maximum depth relative to query root (None means no limit)
    /// * `offset` - Number of flattened DFS entries to skip
    /// * `sort_by` - Optional sibling sort field
    /// * `sort_order` - Optional sibling sort direction
    /// * `directories_only` - Whether to return only directory entries
    ///
    /// # Returns
    /// A flat `Vec<TreeEntry>` in DFS order (directories before their children).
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
        let normalized_path = normalize_prefix_path(path);
        let mut result = Vec::new();
        let traversal_limit = node_limit.map(|limit| offset.unwrap_or(0).saturating_add(limit));

        self.tree_directory_internal(
            normalized_path.as_str(),
            normalized_path.as_str(),
            show_hidden,
            traversal_limit,
            level_limit,
            sort_by,
            sort_order,
            directories_only,
            &mut result,
        )
        .await?;

        Ok(paginate_entries(result, offset, node_limit))
    }

    /// Return one page of flat glob results under `path`.
    ///
    /// The default implementation preserves the current Python behavior by
    /// reusing `tree_directory()` and matching against the returned `rel_path`
    /// values, then slicing matches with an opaque continuation token.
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

        let entries = self
            .tree_directory(
                path,
                show_hidden,
                None,
                level_limit,
                None,
                None,
                None,
                false,
            )
            .await?;

        let mut matched = Vec::new();
        for entry in entries {
            if matcher.is_match(&entry.rel_path) {
                matched.push(GlobEntry {
                    path: entry.path,
                    rel_path: entry.rel_path,
                    name: entry.info.name,
                    is_dir: entry.info.is_dir,
                });
            }
        }
        matched.sort_by(|left, right| compare_rel_paths(&left.rel_path, &right.rel_path));

        let start = decode_offset_token(
            continuation_token.as_deref(),
            path,
            pattern,
            show_hidden,
            level_limit,
        )?;
        if start > matched.len() {
            return Err(Error::invalid_operation("continuation token out of range"));
        }
        let end = page_size
            .map(|limit| start.saturating_add(limit))
            .unwrap_or(matched.len())
            .min(matched.len());
        let next_token = (end < matched.len())
            .then(|| encode_offset_token(end, path, pattern, show_hidden, level_limit));

        Ok(GlobPage {
            entries: matched[start..end].to_vec(),
            next_token,
        })
    }

    /// Internal recursive helper for tree_directory.
    ///
    /// # Arguments
    /// * `base_path` - The original query root (used for rel_path computation)
    /// * `current_path` - The current directory being traversed
    /// * `show_hidden` - Whether to include hidden files
    /// * `node_limit` - Maximum number of nodes to return
    /// * `level_limit` - Maximum depth relative to base_path
    /// * `sort_by` - Optional sibling sort field
    /// * `sort_order` - Optional sibling sort direction
    /// * `directories_only` - Whether to add only directory entries to the result
    /// * `result` - Accumulator for the flat result list
    async fn tree_directory_internal(
        &self,
        base_path: &str,
        current_path: &str,
        show_hidden: bool,
        node_limit: Option<usize>,
        level_limit: Option<usize>,
        sort_by: Option<ListSortBy>,
        sort_order: Option<SortOrder>,
        directories_only: bool,
        result: &mut Vec<TreeEntry>,
    ) -> Result<()> {
        if node_limit.is_some_and(|limit| result.len() >= limit) {
            return Ok(());
        }

        if let Some(limit) = level_limit {
            let current_rel = relative_match_file(base_path, current_path);
            let current_depth = relative_depth(&current_rel);
            // `current_depth >= limit` is a pre-expansion guard: stop before
            // reading the directory.  Equivalent to S3FS's post-generation
            // `depth > limit` filter — both ensure entries at depth > limit
            // are excluded.
            if current_depth >= limit {
                return Ok(());
            }
        }

        let mut entries = self.read_dir(current_path, None, None, None, None).await?;
        sort_directory_entries(&mut entries);
        sort_directory_entries_by(&mut entries, sort_by, sort_order);

        for entry in entries {
            if node_limit.is_some_and(|limit| result.len() >= limit) {
                break;
            }

            let is_hidden_file = !entry.is_dir && entry.name.starts_with('.');
            if is_hidden_file && !show_hidden {
                continue;
            }

            let entry_path = if current_path == "/" {
                format!("/{}", entry.name)
            } else {
                format!("{}/{}", current_path, entry.name)
            };

            let rel_path = relative_match_file(base_path, &entry_path);

            if entry.is_dir || !directories_only {
                result.push(TreeEntry {
                    path: entry_path.clone(),
                    rel_path,
                    info: entry.clone(),
                    extra: std::collections::HashMap::new(),
                });
            }

            if entry.is_dir {
                self.tree_directory_internal(
                    base_path,
                    &entry_path,
                    show_hidden,
                    node_limit,
                    level_limit,
                    sort_by,
                    sort_order,
                    directories_only,
                    result,
                )
                .await?;
            }
        }

        Ok(())
    }

    /// Ensure all parent directories exist for the given path
    ///
    /// # Arguments
    /// * `path` - The path for which to ensure parent directories exist
    /// * `mode` - Unix-style permissions for created directories (default: 0o755)
    ///
    /// # Returns
    /// Ok(()) if successful
    async fn ensure_parent_dirs(&self, path: &str, mode: u32) -> Result<()> {
        // Skip if path is root or has no parent
        if path == "/" || !path.contains('/') {
            return Ok(());
        }

        // Get parent path by removing the last component
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        if parts.len() <= 1 {
            return Ok(());
        }

        let parent_parts = &parts[..parts.len() - 1];
        let mut current = String::new();

        for part in parent_parts {
            current.push('/');
            current.push_str(part);

            // Try to create directory, ignore if already exists
            match self.mkdir(&current, mode).await {
                Ok(_) => {}
                Err(Error::AlreadyExists(_)) => {}
                Err(e) => return Err(e),
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct TreeFS {
        /// Map: directory path -> entries (name, is_dir)
        dirs: HashMap<String, Vec<(String, bool)>>,
        /// Map: file path -> utf-8 content
        files: HashMap<String, String>,
    }

    impl TreeFS {
        /// Add/update a file and its content.
        fn with_file(mut self, path: &str, content: &str) -> Self {
            self.files.insert(path.to_string(), content.to_string());
            self
        }

        /// Define directory entries for a directory.
        fn with_dir_entries(mut self, dir: &str, entries: Vec<(&str, bool)>) -> Self {
            self.dirs.insert(
                dir.to_string(),
                entries
                    .into_iter()
                    .map(|(n, is_dir)| (n.to_string(), is_dir))
                    .collect(),
            );
            self
        }

        /// Helper to build a FileInfo in tests.
        fn file_info(name: String, is_dir: bool) -> FileInfo {
            if is_dir {
                FileInfo::new_dir(name, 0o755)
            } else {
                FileInfo::new_file(name, 0, 0o644)
            }
        }
    }

    #[async_trait]
    impl FileSystem for TreeFS {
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
            let s = self.files.get(path).cloned().unwrap_or_default();
            Ok(s.into_bytes())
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
            path: &str,
            offset: Option<usize>,
            limit: Option<usize>,
            sort_by: Option<ListSortBy>,
            sort_order: Option<SortOrder>,
        ) -> Result<Vec<FileInfo>> {
            let entries = self.dirs.get(path).cloned().unwrap_or_default();
            let entries = entries
                .into_iter()
                .map(|(name, is_dir)| TreeFS::file_info(name, is_dir))
                .collect::<Vec<_>>();
            Ok(apply_read_dir_options(
                entries, offset, limit, sort_by, sort_order,
            ))
        }

        async fn stat(&self, path: &str) -> Result<FileInfo> {
            if self.dirs.contains_key(path) {
                return Ok(TreeFS::file_info(path.to_string(), true));
            }
            if self.files.contains_key(path) {
                return Ok(TreeFS::file_info(path.to_string(), false));
            }
            Ok(TreeFS::file_info(path.to_string(), false))
        }

        async fn rename(&self, _old_path: &str, _new_path: &str) -> Result<()> {
            Ok(())
        }
        async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn test_default_grep_match_file_is_query_root_relative() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("sub", true)])
            .with_dir_entries("/root/sub", vec![("b.txt", false)])
            .with_file("/root/a.txt", "hello\n")
            .with_file("/root/sub/b.txt", "hello\n");

        let out = fs
            .grep(
                "/root",
                "hello",
                GrepOptions {
                    recursive: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let files: Vec<String> = out.matches.into_iter().map(|m| m.file).collect();
        assert!(files.contains(&"a.txt".to_string()));
        assert!(files.contains(&"sub/b.txt".to_string()));
    }

    #[tokio::test]
    async fn test_default_grep_includes_bounded_context() {
        let fs = TreeFS::default().with_file("/root/a.txt", "first\nbefore\nhit\nafter\n");

        let out = fs
            .grep(
                "/root/a.txt",
                "hit",
                GrepOptions {
                    recursive: false,
                    before_context: 2,
                    after_context: 2,
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        let matched = &out.matches[0];
        assert_eq!(matched.size, b"first\nbefore\nhit\nafter\n".len() as u64);
        assert_eq!(matched.line, 3);
        let before = matched.before_context.as_ref().unwrap();
        assert_eq!(before.len(), 2);
        assert_eq!(before[0].line, 1);
        assert_eq!(before[0].content, "first");
        assert_eq!(before[1].line, 2);
        assert_eq!(before[1].content, "before");
        let after = matched.after_context.as_ref().unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].line, 4);
        assert_eq!(after[0].content, "after");
    }

    #[tokio::test]
    async fn test_default_grep_exclude_path_applies_before_node_limit() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("excluded", true), ("ok", true)])
            .with_dir_entries("/root/excluded", vec![("x.txt", false)])
            .with_dir_entries("/root/ok", vec![("y.txt", false)])
            .with_file("/root/excluded/x.txt", "hit\n")
            .with_file("/root/ok/y.txt", "hit\n");

        let out = fs
            .grep(
                "/root",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(1),
                    exclude_path: Some("/root/excluded"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        assert_eq!(out.matches[0].file, "ok/y.txt");
    }

    #[tokio::test]
    async fn test_default_grep_level_limit_applies_before_node_limit() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("deep", true)])
            .with_dir_entries("/root/deep", vec![("b.txt", false)])
            .with_file("/root/a.txt", "hit\n")
            .with_file("/root/deep/b.txt", "hit\n");

        let out = fs
            .grep(
                "/root",
                "hit",
                GrepOptions {
                    recursive: true,
                    node_limit: Some(1),
                    level_limit: Some(1),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        assert_eq!(out.count, 1);
        assert_eq!(out.matches[0].file, "a.txt");
    }

    // ── tree_directory default implementation tests ──

    fn tree_names(entries: &[TreeEntry]) -> Vec<String> {
        entries.iter().map(|e| e.info.name.clone()).collect()
    }

    fn tree_paths(entries: &[TreeEntry]) -> Vec<String> {
        entries.iter().map(|e| e.path.clone()).collect()
    }

    fn tree_rel_paths(entries: &[TreeEntry]) -> Vec<String> {
        entries.iter().map(|e| e.rel_path.clone()).collect()
    }

    /// Run the default tree traversal for the common `/root` test case.
    async fn root_tree(
        fs: &TreeFS,
        show_hidden: bool,
        node_limit: Option<usize>,
        level_limit: Option<usize>,
    ) -> Vec<TreeEntry> {
        fs.tree_directory(
            "/root",
            show_hidden,
            node_limit,
            level_limit,
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap()
    }

    /// Assert tree entry names in order.
    fn assert_tree_names(entries: &[TreeEntry], expected: &[&str]) {
        assert_eq!(tree_names(entries), strings(expected));
    }

    /// Assert tree entry relative paths in order.
    fn assert_tree_rel_paths(entries: &[TreeEntry], expected: &[&str]) {
        assert_eq!(tree_rel_paths(entries), strings(expected));
    }

    /// Convert string slices to owned strings for assertions.
    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[tokio::test]
    async fn test_tree_empty_dir() {
        let fs = TreeFS::default().with_dir_entries("/root", vec![]);

        let entries = root_tree(&fs, false, None, None).await;

        assert!(entries.is_empty(), "empty dir returns empty vec");
    }

    #[tokio::test]
    async fn test_tree_single_layer_files() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![("c.txt", false), ("a.txt", false), ("b.txt", false)],
        );

        let entries = root_tree(&fs, false, None, None).await;
        let default_page = fs
            .read_dir("/root", Some(1), Some(1), None, None)
            .await
            .unwrap();
        let page = fs
            .read_dir(
                "/root",
                Some(1),
                Some(1),
                Some(ListSortBy::Name),
                Some(SortOrder::Desc),
            )
            .await
            .unwrap();

        assert_eq!(entries.len(), 3);
        assert_tree_names(&entries, &["a.txt", "b.txt", "c.txt"]);
        assert_tree_rel_paths(&entries, &["a.txt", "b.txt", "c.txt"]);
        assert_eq!(default_page[0].name, "b.txt");
        assert_eq!(page[0].name, "b.txt");

        let mut by_mtime = vec![
            TreeFS::file_info("a.txt".to_string(), false),
            TreeFS::file_info("b.txt".to_string(), false),
            TreeFS::file_info("c.txt".to_string(), false),
        ];
        by_mtime[0].mod_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1);
        by_mtime[1].mod_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(2);
        by_mtime[2].mod_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(2);
        let page = apply_read_dir_options(
            by_mtime,
            None,
            Some(2),
            Some(ListSortBy::Mtime),
            Some(SortOrder::Desc),
        );
        assert_eq!(
            page.iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            vec!["b.txt", "c.txt"]
        );
    }

    #[tokio::test]
    async fn test_tree_nested_dfs_order() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("Sub", true), ("b", true)])
            .with_dir_entries("/root/Sub", vec![("b.txt", false)])
            .with_dir_entries("/root/b", vec![]);

        let entries = root_tree(&fs, false, None, None).await;

        assert_eq!(entries.len(), 4);
        assert_tree_names(&entries, &["b", "Sub", "b.txt", "a.txt"]);
        assert_tree_rel_paths(&entries, &["b", "Sub", "Sub/b.txt", "a.txt"]);
        assert_eq!(
            tree_paths(&entries),
            vec!["/root/b", "/root/Sub", "/root/Sub/b.txt", "/root/a.txt"]
        );
        assert_eq!(entries[0].info.mode, 0o755);
        assert!(entries[0].info.is_dir);
        assert_eq!(entries[1].info.mode, 0o755);
        assert!(entries[1].info.is_dir);
        assert_eq!(entries[2].info.mode, 0o644);
        assert!(!entries[2].info.is_dir);
        assert!(entries.iter().all(|entry| entry.extra.is_empty()));
    }

    #[tokio::test]
    async fn test_tree_node_limit() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![
                ("e.txt", false),
                ("c.txt", false),
                ("a.txt", false),
                ("d.txt", false),
                ("b.txt", false),
            ],
        );

        let entries = fs
            .tree_directory(
                "/root",
                false,
                Some(3),
                None,
                Some(1),
                Some(ListSortBy::Name),
                Some(SortOrder::Asc),
                false,
            )
            .await
            .unwrap();

        assert_eq!(entries.len(), 3);
        assert_tree_names(&entries, &["b.txt", "c.txt", "d.txt"]);
    }

    #[tokio::test]
    async fn test_tree_directories_only_filters_before_pagination() {
        let fs = TreeFS::default()
            .with_dir_entries(
                "/root",
                vec![
                    ("file-a.txt", false),
                    ("dir-a", true),
                    ("file-b.txt", false),
                    ("dir-b", true),
                ],
            )
            .with_dir_entries("/root/dir-a", vec![])
            .with_dir_entries("/root/dir-b", vec![]);

        let entries = fs
            .tree_directory(
                "/root",
                false,
                Some(1),
                None,
                Some(1),
                Some(ListSortBy::Name),
                Some(SortOrder::Asc),
                true,
            )
            .await
            .unwrap();

        assert_tree_names(&entries, &["dir-b"]);
    }

    #[tokio::test]
    async fn test_tree_node_limit_zero() {
        let fs = TreeFS::default().with_dir_entries("/root", vec![("a.txt", false)]);

        let entries = root_tree(&fs, false, Some(0), None).await;

        assert!(entries.is_empty(), "node_limit=0 returns empty");
    }

    #[tokio::test]
    async fn test_tree_level_limit_zero() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("sub", true)])
            .with_dir_entries("/root/sub", vec![("b.txt", false)]);

        let entries = root_tree(&fs, false, None, Some(0)).await;

        assert!(
            entries.is_empty(),
            "level_limit=0 returns empty (root not expanded)"
        );
    }

    #[tokio::test]
    async fn test_tree_level_limit_one() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("sub", true)])
            .with_dir_entries("/root/sub", vec![("b.txt", false)]);

        let entries = root_tree(&fs, false, None, Some(1)).await;

        assert_eq!(entries.len(), 2);
        assert_tree_names(&entries, &["sub", "a.txt"]);
    }

    #[tokio::test]
    async fn test_tree_level_limit_none() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a.txt", false), ("sub", true)])
            .with_dir_entries("/root/sub", vec![("b.txt", false), ("deep", true)])
            .with_dir_entries("/root/sub/deep", vec![("c.txt", false)]);

        let entries = root_tree(&fs, false, None, None).await;

        assert_eq!(entries.len(), 5);
        assert!(tree_paths(&entries).contains(&"/root/sub/deep/c.txt".to_string()));
    }

    #[tokio::test]
    async fn test_tree_show_hidden_false() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![("a.txt", false), (".hidden", false), ("visible", true)],
        );

        let entries = root_tree(&fs, false, None, None).await;

        let names = tree_names(&entries);
        assert!(names.contains(&"a.txt".to_string()));
        assert!(names.contains(&"visible".to_string()));
        assert!(!names.contains(&".hidden".to_string()));
    }

    #[tokio::test]
    async fn test_tree_show_hidden_false_dir_preserved() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![(".hidden_dir", true)])
            .with_dir_entries("/root/.hidden_dir", vec![("secret.txt", false)]);

        let entries = root_tree(&fs, false, None, None).await;

        assert_eq!(entries.len(), 2);
        assert_tree_names(&entries, &[".hidden_dir", "secret.txt"]);
    }

    #[tokio::test]
    async fn test_tree_show_hidden_true() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![("a.txt", false), (".hidden", false), (".hidden_dir", true)],
        );

        let entries = root_tree(&fs, true, None, None).await;

        let names = tree_names(&entries);
        assert!(names.contains(&"a.txt".to_string()));
        assert!(names.contains(&".hidden".to_string()));
        assert!(names.contains(&".hidden_dir".to_string()));
    }

    #[tokio::test]
    async fn test_tree_root_path() {
        let fs = TreeFS::default().with_dir_entries("/", vec![("a.txt", false), ("sub", true)]);

        let entries = fs
            .tree_directory("/", false, None, None, None, None, None, false)
            .await
            .unwrap();

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/sub");
        assert_eq!(entries[0].rel_path, "sub");
    }

    #[tokio::test]
    async fn test_tree_deep_nesting() {
        let fs = TreeFS::default()
            .with_dir_entries("/a", vec![("b", true)])
            .with_dir_entries("/a/b", vec![("c", true)])
            .with_dir_entries("/a/b/c", vec![("d", true)])
            .with_dir_entries("/a/b/c/d", vec![("e", true)])
            .with_dir_entries("/a/b/c/d/e", vec![("f.txt", false)]);

        let entries = fs
            .tree_directory("/a", false, None, None, None, None, None, false)
            .await
            .unwrap();

        assert_eq!(entries.len(), 5);
        assert_eq!(
            tree_paths(&entries),
            vec![
                "/a/b",
                "/a/b/c",
                "/a/b/c/d",
                "/a/b/c/d/e",
                "/a/b/c/d/e/f.txt"
            ]
        );
    }

    #[tokio::test]
    async fn test_tree_mixed_scenario() {
        let fs = TreeFS::default()
            .with_dir_entries(
                "/root",
                vec![
                    ("a.txt", false),
                    (".hidden_file", false),
                    ("sub", true),
                    (".hidden_dir", true),
                ],
            )
            .with_dir_entries("/root/sub", vec![("b.txt", false)])
            .with_dir_entries("/root/.hidden_dir", vec![("secret.txt", false)]);

        let entries = root_tree(&fs, false, None, None).await;

        assert_eq!(entries.len(), 5);
        let names = tree_names(&entries);
        assert!(names.contains(&"a.txt".to_string()));
        assert!(names.contains(&"sub".to_string()));
        assert!(names.contains(&"b.txt".to_string()));
        assert!(names.contains(&".hidden_dir".to_string()));
        assert!(names.contains(&"secret.txt".to_string()));
        assert!(!names.contains(&".hidden_file".to_string()));
    }

    /// Test helper that calls `glob_directory` with a fixed `/root` query root.
    ///
    /// Args:
    /// - `fs`: The `TreeFS` instance under test.
    /// - `pattern`: The glob pattern to match.
    /// - `page_size`: The requested page size.
    /// - `continuation_token`: The pagination token for the next page.
    ///
    /// Returns:
    /// - A `GlobPage` on success. In tests this helper uses `unwrap()`, so any
    ///   error fails the test immediately.
    async fn root_glob(
        fs: &TreeFS,
        pattern: &str,
        page_size: Option<usize>,
        continuation_token: Option<String>,
    ) -> crate::core::GlobPage {
        fs.glob_directory("/root", pattern, false, page_size, None, continuation_token)
            .await
            .unwrap()
    }

    /// Test helper that extracts each entry's `rel_path` from a `GlobPage`.
    ///
    /// Args:
    /// - `page`: The glob page whose relative paths should be collected.
    ///
    /// Returns:
    /// - A list of `rel_path` values in their original order, suitable for
    ///   result-content and ordering assertions.
    fn glob_rel_paths(page: &crate::core::GlobPage) -> Vec<String> {
        page.entries
            .iter()
            .map(|entry| entry.rel_path.clone())
            .collect()
    }

    #[tokio::test]
    async fn test_glob_directory_matches_full_relative_path_semantics() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("sub", true), ("top.md", false)])
            .with_dir_entries(
                "/root/sub",
                vec![("nested.md", false), ("nested.txt", false)],
            );

        let page = root_glob(&fs, "**/*.md", None, None).await;

        assert_eq!(glob_rel_paths(&page), vec!["sub/nested.md", "top.md"]);
        assert!(page.next_token.is_none());
    }

    #[tokio::test]
    async fn test_glob_directory_anchors_multi_segment_patterns_at_root() {
        let fs = TreeFS::default()
            .with_dir_entries("/root", vec![("a", true), ("x", true)])
            .with_dir_entries("/root/a", vec![("b", true)])
            .with_dir_entries("/root/a/b", vec![("c.md", false)])
            .with_dir_entries("/root/x", vec![("a", true)])
            .with_dir_entries("/root/x/a", vec![("b", true)])
            .with_dir_entries("/root/x/a/b", vec![("c.md", false)]);

        let page = root_glob(&fs, "a/**/*.md", None, None).await;

        assert_eq!(glob_rel_paths(&page), vec!["a/b/c.md"]);
    }

    #[tokio::test]
    async fn test_glob_directory_paginates_with_opaque_offset_tokens() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![("a.md", false), ("b.md", false), ("c.md", false)],
        );

        let first = root_glob(&fs, "*.md", Some(2), None).await;
        assert_eq!(glob_rel_paths(&first), vec!["a.md", "b.md"]);
        assert!(first.next_token.is_some());

        let second = root_glob(&fs, "*.md", Some(2), first.next_token).await;
        assert_eq!(glob_rel_paths(&second), vec!["c.md"]);
        assert!(second.next_token.is_none());
    }

    #[tokio::test]
    async fn test_glob_directory_rejects_token_from_different_query_scope() {
        let fs = TreeFS::default().with_dir_entries(
            "/root",
            vec![("a.md", false), ("b.md", false), ("c.md", false)],
        );

        let first = root_glob(&fs, "*.md", Some(2), None).await;
        let err = fs
            .glob_directory("/root", "*.txt", false, Some(2), None, first.next_token)
            .await
            .unwrap_err();

        assert!(matches!(err, Error::InvalidOperation(_)));
    }

    #[tokio::test]
    async fn test_glob_directory_empty_pattern_is_invalid() {
        let fs = TreeFS::default().with_dir_entries("/root", vec![("a.md", false)]);

        let err = fs
            .glob_directory("/root", "", false, None, None, None)
            .await
            .unwrap_err();

        assert!(matches!(err, Error::InvalidOperation(_)));
    }

    #[tokio::test]
    async fn test_glob_directory_empty_pattern_is_invalid_for_empty_directory() {
        let fs = TreeFS::default().with_dir_entries("/root", vec![]);

        let err = fs
            .glob_directory("/root", "", false, None, None, None)
            .await
            .unwrap_err();

        assert!(matches!(err, Error::InvalidOperation(_)));
    }

    #[tokio::test]
    async fn test_glob_directory_zero_page_size_is_invalid() {
        let fs = TreeFS::default().with_dir_entries("/root", vec![("a.md", false)]);

        let err = fs
            .glob_directory("/root", "*.md", false, Some(0), None, None)
            .await
            .unwrap_err();

        assert!(matches!(err, Error::InvalidOperation(_)));
    }
}
