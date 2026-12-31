use futures::stream::{self, StreamExt};

use super::*;

impl GitService {
    /// Build a new commit on `branch` reflecting the current state of the
    /// account's VFS subtree.
    ///
    /// - If `paths` is `Some`, only those account-relative paths are
    ///   considered. Directories are expanded recursively.
    /// - If `paths` is `None`, the full `/local/{account}` subtree is
    ///   enumerated via `enumerate::collect_all`.
    ///
    /// The first commit persists an empty tree if no paths change. On later
    /// no-op commits the branch ref is untouched and `CommitResponse::Noop`
    /// is returned.
    ///
    /// Entries in `paths` may identify files, directories, or paths deleted
    /// since the previous snapshot. Directories are expanded recursively;
    /// missing entries remove matching files/subtrees from the snapshot.
    ///
    /// On a CAS conflict, returns `GitError::ConcurrentCommit` so the
    /// caller can decide whether to retry. There is intentionally no
    /// retry loop inside `commit()`.
    ///
    /// Fast Path 1: when an [`IndexStore`] is configured and the cached
    /// snapshot's `parent_oid` matches `prev_head`, candidates whose
    /// `(size, mtime_ns)` match the cached entry skip read+SHA-1 and reuse
    /// the cached blob OID. Any cache miss / parent mismatch / decode
    /// error silently falls back to the slow path; a stale or corrupt
    /// index can never produce an incorrect commit.
    pub async fn commit(&self, req: CommitRequest) -> Result<CommitResponse, GitError> {
        validate_account_id(&req.account)?;
        if let Some(paths) = &req.paths {
            for path in paths {
                validate_relative_path(path)?;
            }
        }

        let ctx = Arc::new(FsContextInner::new(req.account.clone()));
        FS_CTX.scope(ctx, self.commit_impl(req)).await
    }

    async fn commit_impl(&self, req: CommitRequest) -> Result<CommitResponse, GitError> {
        let CommitRequest {
            account,
            branch,
            message,
            paths,
            author_name,
            author_email,
        } = req;
        let commit_started = std::time::Instant::now();
        let ref_name = format!("refs/heads/{branch}");

        // Load ignore matcher and initialize counters.
        //
        // `credited_ignored` / `credited_removed` deduplicate counting across
        // the per-path iterations of a scoped commit: a path listed twice, or
        // listed both as a directory and as a file under it, is processed by
        // multiple iterations but must be credited at most once to `ignored`
        // (on-disk skip) and once to `changed` (snapshot removal). The tree
        // itself is already correct — `editor.remove` is idempotent and the
        // BTreeSet dedups candidates — only the reported counts need guarding.
        let ignore_matcher = load_ignore_matcher(&self.vfs, &account).await?;
        let mut ignored = 0usize;
        let mut changed = 0usize;
        let mut credited_ignored: HashSet<String> = HashSet::new();
        let mut credited_removed: HashSet<String> = HashSet::new();

        let mut include_path = |path: &str| -> bool {
            if crate::git::enumerate::prune_path(path) {
                return false;
            }
            if !should_track_path(path, &ignore_matcher) {
                if credited_ignored.insert(path.to_string()) {
                    ignored += 1;
                }
                return false;
            }
            true
        };

        // 1. Resolve current HEAD (may not exist → root commit).
        let prev_head: Option<ObjectId> = match self.ref_store.read(&account, &ref_name).await {
            Ok(oid) => Some(oid),
            Err(RefStoreError::NotFound(_)) => None,
            Err(e) => return Err(e.into()),
        };
        let overlay = self.overlay(&account).await?;
        let prev_tree: Option<ObjectId> = match prev_head {
            Some(commit_oid) => Some(
                load_commit_meta(self.object_store.as_ref(), &overlay, &account, &commit_oid)
                    .await?
                    .tree,
            ),
            None => None,
        };

        // 1b. Fast Path 1: load the persisted commit index for this branch
        //     and verify its `parent_oid` matches `prev_head`. Any mismatch /
        //     missing file / decode error → no cache for this commit.
        let prev_index: Option<CommitIndex> = match (&self.index_store, prev_head) {
            (Some(store), Some(head)) => match store.load(&account, &branch).await {
                Ok(Some(idx)) if idx.parent_oid == head => Some(idx),
                Ok(_) => None,
                Err(e) => {
                    warn!(
                        "commit index load failed for {account}/{branch}: {e}; \
                           falling back to slow path"
                    );
                    None
                }
            },
            _ => None,
        };
        // Track whether Fast Path 1 is even potentially live: if disabled
        // (`index_store` is None), we skip the new-index build below.
        let fast_path_active = self.index_store.is_some() && prev_index.is_some();

        // 2. Build TreeEditor from prev tree if any; otherwise start empty.
        //    (The well-known empty-tree oid is not guaranteed to exist in the
        //    store, so we cannot blindly hand it to `from_tree`.)
        let mut editor = match prev_tree {
            Some(t) => {
                crate::git::tree_builder::TreeEditor::from_tree(
                    self.object_store.as_ref(),
                    &account,
                    t,
                )
                .await?
            }
            None => crate::git::tree_builder::TreeEditor::empty(),
        };

        // 2.5. Explicit paths: classify each entry as File / Directory /
        //      NotFound via a single VFS stat, and assemble three locals:
        //
        //      * `candidates` - the deduped set of files this commit will
        //        process. Directories contribute their recursive listing
        //        (pruned) plus any prev_tree paths under the same prefix
        //        (so deletions inside the directory surface as a remove).
        //        A NotFound entry behaves the same way for any prev_tree
        //        paths under its prefix, treating it as "delete whatever
        //        used to live here".
        //      * `cleanup_exact` - keys to drop from the new index seed
        //        before the main loop re-fills them.
        //      * `cleanup_prefixes` - directory-style prefixes ("docs/")
        //        whose contents in the new index seed must also be dropped.
        //
        //      Pruning is applied uniformly: explicit files, expanded
        //      directory contents, and prev_tree-derived entries all run
        //      through `prune_path`. A path supplied by the caller that is
        //      pruned is silently dropped (no error, no warn).
        let mut cleanup_exact: HashSet<String> = HashSet::new();
        let mut cleanup_prefixes: Vec<String> = Vec::new();
        let mut known_file_info: HashMap<String, FileInfo> = HashMap::new();

        // `prev_lookup_cache` memoises decoded prev_tree subtree contents keyed
        // on tree OID, pre-seeded with the editor's root entries so scoped
        // lookups never flatten untouched parts of the account tree.
        let mut prev_lookup_cache = crate::git::tree_builder::TreeLookupCache::new();
        if let Some(t) = prev_tree {
            prev_lookup_cache.seed(t, editor.root.clone());
        }
        let collect_snapshot_log_paths = self.snapshot_log_store.is_some();
        let mut actual_changed_paths: Vec<String> = Vec::new();

        let candidates: Vec<String> = match &paths {
            Some(ps) => {
                let mut set: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();

                for p in ps {
                    let abs = format!("/local/{}/{}", account, p);
                    match self.vfs.stat(&abs).await {
                        Ok(info) if info.is_dir => {
                            // Directory: recursive listing + prev_tree subtree. Include an
                            // old blob at this exact path too (file -> directory), even if
                            // the new directory is empty and contributes no listed files.
                            cleanup_exact.insert(p.clone());
                            cleanup_prefixes.push(format!("{}/", p));

                            let listed =
                                crate::git::enumerate::collect_under(&self.vfs, &account, p)
                                    .await?;
                            for (rel, file_info) in listed {
                                if include_path(&rel) {
                                    known_file_info.insert(rel.clone(), file_info);
                                    set.insert(rel);
                                }
                            }

                            if let Some(t) = prev_tree {
                                let prev_entry = crate::git::tree_builder::lookup_cached(
                                    self.object_store.as_ref(),
                                    &account,
                                    t,
                                    p,
                                    &mut prev_lookup_cache,
                                )
                                .await?;
                                let scoped_prev: Vec<String> = match prev_entry {
                                    Some((subtree_oid, mode)) if mode.is_tree() => {
                                        let pref = format!("{}/", p);
                                        crate::git::tree_builder::flatten(
                                            self.object_store.as_ref(),
                                            &account,
                                            subtree_oid,
                                            &None,
                                        )
                                        .await?
                                        .into_iter()
                                        .map(|(sub, _)| format!("{pref}{sub}"))
                                        .collect()
                                    }
                                    Some(_) => vec![p.clone()],
                                    None => Vec::new(),
                                };
                                for path in scoped_prev {
                                    if should_track_path(&path, &ignore_matcher) {
                                        set.insert(path);
                                    } else {
                                        editor
                                            .remove(self.object_store.as_ref(), &account, &path)
                                            .await?;
                                        if credited_removed.insert(path.clone()) {
                                            changed += 1;
                                            if collect_snapshot_log_paths {
                                                actual_changed_paths.push(path);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Ok(info) => {
                            // File: take it verbatim, subject to pruning and ignore.
                            cleanup_exact.insert(p.clone());
                            cleanup_prefixes.push(format!("{}/", p));
                            if include_path(p) {
                                known_file_info.insert(p.clone(), info);
                                set.insert(p.clone());
                            } else if let Some(t) = prev_tree {
                                let was_tracked_blob = crate::git::tree_builder::lookup_cached(
                                    self.object_store.as_ref(),
                                    &account,
                                    t,
                                    p,
                                    &mut prev_lookup_cache,
                                )
                                .await?
                                .is_some_and(|(_, mode)| !mode.is_tree());
                                if was_tracked_blob && credited_removed.insert(p.clone()) {
                                    editor
                                        .remove(self.object_store.as_ref(), &account, p)
                                        .await?;
                                    changed += 1;
                                    if collect_snapshot_log_paths {
                                        actual_changed_paths.push(p.clone());
                                    }
                                }
                            }
                        }
                        Err(e) if is_not_found(&e) => {
                            warn!(
                                "commit path {:?} not found in VFS; \
                                 treating as deletion of any matching subtree",
                                p
                            );
                            cleanup_exact.insert(p.clone());
                            cleanup_prefixes.push(format!("{}/", p));

                            let track_exact = include_path(p);
                            if track_exact {
                                set.insert(p.clone());
                            }
                            if let Some(t) = prev_tree {
                                let prev_entry = crate::git::tree_builder::lookup_cached(
                                    self.object_store.as_ref(),
                                    &account,
                                    t,
                                    p,
                                    &mut prev_lookup_cache,
                                )
                                .await?;
                                match prev_entry {
                                    Some((_, mode)) if !mode.is_tree() => {
                                        if !track_exact && credited_removed.insert(p.clone()) {
                                            editor
                                                .remove(self.object_store.as_ref(), &account, p)
                                                .await?;
                                            changed += 1;
                                            if collect_snapshot_log_paths {
                                                actual_changed_paths.push(p.clone());
                                            }
                                        }
                                    }
                                    Some((subtree_oid, _)) => {
                                        let pref = format!("{}/", p);
                                        let subtree_paths = crate::git::tree_builder::flatten(
                                            self.object_store.as_ref(),
                                            &account,
                                            subtree_oid,
                                            &None,
                                        )
                                        .await?;
                                        for (sub, _) in subtree_paths {
                                            let path = format!("{pref}{sub}");
                                            if should_track_path(&path, &ignore_matcher) {
                                                set.insert(path);
                                            } else {
                                                editor
                                                    .remove(
                                                        self.object_store.as_ref(),
                                                        &account,
                                                        &path,
                                                    )
                                                    .await?;
                                                if credited_removed.insert(path.clone()) {
                                                    changed += 1;
                                                    if collect_snapshot_log_paths {
                                                        actual_changed_paths.push(path);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    None => {}
                                }
                            }
                        }
                        Err(e) => return Err(e.into()),
                    }
                }

                set.into_iter().collect()
            }
            None => {
                let listed = crate::git::enumerate::collect_all(&self.vfs, &account).await?;
                let mut set: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
                for (p, file_info) in listed {
                    if include_path(&p) {
                        known_file_info.insert(p.clone(), file_info);
                        set.insert(p);
                    }
                }
                if let Some(t) = prev_tree {
                    let prev_paths = crate::git::tree_builder::flatten(
                        self.object_store.as_ref(),
                        &account,
                        t,
                        &None,
                    )
                    .await?;
                    for (p, _) in prev_paths {
                        if should_track_path(&p, &ignore_matcher) {
                            set.insert(p);
                        } else {
                            editor
                                .remove(self.object_store.as_ref(), &account, &p)
                                .await?;
                            if credited_removed.insert(p.clone()) {
                                changed += 1;
                                if collect_snapshot_log_paths {
                                    actual_changed_paths.push(p.clone());
                                }
                            }
                        }
                    }
                }
                set.into_iter().collect()
            }
        };

        // 3b. Seed the new index. For partial commits (paths=Some), unlisted
        //     paths in the previous index must be preserved verbatim — they
        //     were not enumerated this round, so the cache should keep them.
        //     For full enumeration (paths=None), start empty: only paths seen
        //     this commit end up in the new index.
        let mut new_index_entries: HashMap<String, IndexEntry> =
            match (self.index_store.is_some(), &paths, &prev_index) {
                (true, Some(_), Some(idx)) => idx.entries.clone(),
                (true, _, _) => HashMap::new(),
                _ => HashMap::new(),
            };
        // For partial commits we still need to drop entries for any explicitly
        // listed path before we re-fill it — otherwise a deleted path that
        // was in the old index would linger. Directory entries clean by
        // prefix; file/NotFound entries clean by exact key.
        if paths.is_some() {
            for key in &cleanup_exact {
                new_index_entries.remove(key);
            }
            if !cleanup_prefixes.is_empty() {
                new_index_entries
                    .retain(|k, _| !cleanup_prefixes.iter().any(|pref| k.starts_with(pref)));
            }
        }

        // Filter index seed for ignored paths
        if self.index_store.is_some() {
            new_index_entries.retain(|path, _| should_track_path(path, &ignore_matcher));
        }

        // 4. For each candidate: detect delete vs upsert. Reuse `FileInfo`
        //    collected during enumeration to skip redundant VFS stats, and
        //    pipeline slow-path blob reads/hashes/writes with bounded
        //    concurrency (16) while preserving deterministic tree order.
        const RACY_GRANULARITY_MARGIN_NS: i128 = 1_000_000_000;
        let writer = self.write_store();
        let index_saved_at_ns: Option<i128> = prev_index.as_ref().and_then(|idx| {
            idx.saved_at_ns.map(|saved| {
                saved
                    .saturating_sub(i128::from(idx.commit_duration_ns))
                    .saturating_sub(RACY_GRANULARITY_MARGIN_NS)
            })
        });

        struct ResolvedCandidate {
            rel_path: String,
            stat: Option<(u64, i128)>,
            prev_entry: Option<(ObjectId, gix_object::tree::EntryMode)>,
            oid: Option<ObjectId>,
        }

        let mut planned: Vec<ResolvedCandidate> = Vec::with_capacity(candidates.len());
        let mut slow_indices: Vec<usize> = Vec::new();

        for rel_path in candidates {
            let file_info = if let Some(info) = known_file_info.remove(&rel_path) {
                if !info.is_dir {
                    Some(info)
                } else {
                    None
                }
            } else {
                let abs = format!("/local/{}/{}", account, rel_path);
                match self.vfs.stat(&abs).await {
                    Ok(info) if !info.is_dir => Some(info),
                    Ok(_) => None,
                    Err(e) if is_not_found(&e) => None,
                    Err(e) => return Err(e.into()),
                }
            };
            let prev_entry = match prev_tree {
                Some(t) => {
                    crate::git::tree_builder::lookup_cached(
                        self.object_store.as_ref(),
                        &account,
                        t,
                        &rel_path,
                        &mut prev_lookup_cache,
                    )
                    .await?
                }
                None => None,
            };
            match file_info {
                Some(info) => {
                    let stat = stat_signature(&info);
                    let cached = prev_index
                        .as_ref()
                        .and_then(|idx| idx.entries.get(&rel_path));
                    let fast_oid = match (cached, stat) {
                        (Some(entry), Some((size, mtime_ns)))
                            if entry.size == size
                                && entry.mtime_ns == mtime_ns
                                && index_saved_at_ns.is_some_and(|saved| mtime_ns < saved) =>
                        {
                            Some(entry.oid)
                        }
                        _ => None,
                    };
                    let idx = planned.len();
                    if fast_oid.is_none() {
                        slow_indices.push(idx);
                    }
                    planned.push(ResolvedCandidate {
                        rel_path,
                        stat,
                        prev_entry,
                        oid: fast_oid,
                    });
                }
                None => {
                    planned.push(ResolvedCandidate {
                        rel_path,
                        stat: None,
                        prev_entry,
                        oid: None,
                    });
                }
            }
        }

        if !slow_indices.is_empty() {
            let slow_jobs: Vec<(usize, String, Option<u64>, Option<ObjectId>)> = slow_indices
                .into_iter()
                .map(|idx| {
                    let item = &planned[idx];
                    (
                        idx,
                        item.rel_path.clone(),
                        item.stat.map(|(size, _)| size),
                        item.prev_entry.as_ref().map(|(o, _)| *o),
                    )
                })
                .collect();
            let blob_exists_precheck = self.blob_exists_precheck;
            let slow_results: Vec<Result<(usize, Option<(ObjectId, bool)>), GitError>> =
                stream::iter(slow_jobs)
                    .map(|(idx, rel_path, expected_size, prev_oid)| {
                        let vfs = self.vfs.clone();
                        let writer = writer.clone();
                        let account = account.clone();
                        async move {
                            let abs = format!("/local/{}/{}", account, rel_path);
                            let mut bytes = Vec::new();
                            let mut cache_stat = true;
                            for attempt in 0..2 {
                                bytes = match vfs.read(&abs, 0, 0).await {
                                    Ok(bytes) => bytes,
                                    Err(
                                        crate::core::errors::Error::NotFound(_)
                                        | crate::core::errors::Error::IsADirectory(_)
                                        | crate::core::errors::Error::NotADirectory(_),
                                    ) => return Ok((idx, None)),
                                    Err(crate::core::errors::Error::Plugin(msg))
                                        if msg.starts_with("is a directory:") =>
                                    {
                                        return Ok((idx, None));
                                    }
                                    Err(e) => return Err(e.into()),
                                };
                                if attempt == 0
                                    && bytes.is_empty()
                                    && expected_size.is_some_and(|size| size > 0)
                                {
                                    // Re-read once on unexpected 0-byte read (e.g. O_TRUNC)
                                    // and skip caching pre-read stat in CommitIndex.
                                    cache_stat = false;
                                    continue;
                                }
                                break;
                            }
                            let oid = gix_object::compute_hash(
                                gix_hash::Kind::Sha1,
                                gix_object::Kind::Blob,
                                &bytes,
                            );
                            let unchanged = prev_oid == Some(oid);
                            if !unchanged
                                && !(blob_exists_precheck && writer.exists(&account, &oid).await?)
                            {
                                crate::git::util::put_hashed_object(
                                    writer.as_ref(),
                                    &account,
                                    gix_object::Kind::Blob,
                                    oid,
                                    &bytes,
                                )
                                .await?;
                            }
                            Ok((idx, Some((oid, cache_stat))))
                        }
                    })
                    .buffered(16)
                    .collect()
                    .await;
            for res in slow_results {
                match res? {
                    (idx, Some((oid, cache_stat))) => {
                        planned[idx].oid = Some(oid);
                        if !cache_stat {
                            planned[idx].stat = None;
                        }
                    }
                    (idx, None) => {
                        planned[idx].oid = None;
                        planned[idx].stat = None;
                    }
                }
            }
        }

        for item in planned {
            let Some(oid) = item.oid else {
                if item.prev_entry.is_some() {
                    editor
                        .remove(self.object_store.as_ref(), &account, &item.rel_path)
                        .await?;
                    changed += 1;
                    if collect_snapshot_log_paths {
                        actual_changed_paths.push(item.rel_path.clone());
                    }
                }
                if self.index_store.is_some() {
                    new_index_entries.remove(&item.rel_path);
                }
                continue;
            };
            let prev_was_tree = item
                .prev_entry
                .as_ref()
                .map(|(_, mode)| mode.is_tree())
                .unwrap_or(false);
            if item.prev_entry.as_ref().map(|(o, _)| *o) != Some(oid) {
                editor
                    .upsert(self.object_store.as_ref(), &account, &item.rel_path, oid)
                    .await?;
                changed += 1;
                if collect_snapshot_log_paths {
                    actual_changed_paths.push(item.rel_path.clone());
                    if prev_was_tree {
                        let pref = format!("{}/", item.rel_path);
                        if let Some((old_tree_oid, _)) = item.prev_entry.as_ref() {
                            let subtree_paths = crate::git::tree_builder::flatten(
                                self.object_store.as_ref(),
                                &account,
                                *old_tree_oid,
                                &None,
                            )
                            .await?;
                            for (path, _) in subtree_paths {
                                actual_changed_paths.push(format!("{pref}{path}"));
                            }
                        }
                    }
                }
            }

            if self.index_store.is_some() {
                if let Some((size, mtime_ns)) = item.stat {
                    new_index_entries.insert(
                        item.rel_path,
                        IndexEntry {
                            size,
                            mtime_ns,
                            oid,
                        },
                    );
                } else {
                    new_index_entries.remove(&item.rel_path);
                }
            }
        }

        // 5. An existing branch reuses HEAD when unchanged. The on-disk
        //    (size, mtime_ns) for enumerated paths may have shifted
        //    (e.g. `touch` of an unchanged file). Persist the refreshed index
        //    keyed on the *current* HEAD so the next commit can still hit the
        //    fast path. Soft-fail on save errors.
        if let (0, Some(head)) = (changed, prev_head) {
            if let Some(store) = &self.index_store {
                let new_index = CommitIndex {
                    parent_oid: head,
                    entries: new_index_entries,
                    // Stamped from the backing file's mtime on the next load.
                    saved_at_ns: None,
                    commit_duration_ns: commit_started
                        .elapsed()
                        .as_nanos()
                        .min(u64::MAX as u128) as u64,
                };
                if let Err(e) = store.save(&account, &branch, &new_index).await {
                    warn!("commit index save failed for {account}/{branch}: {e}");
                }
            }
            let _ = fast_path_active;
            return Ok(CommitResponse::Noop {
                commit_oid: head,
                ignored,
            });
        }

        // 6. Write the new tree + the commit object.
        let new_tree = editor.write(writer.as_ref(), &account).await?;
        let parents: Vec<ObjectId> = prev_head.iter().copied().collect();
        let (commit_oid, committed_at) = crate::git::commit::write_commit_with_time(
            writer.as_ref(),
            &account,
            Some(&branch),
            new_tree,
            parents,
            &author_name,
            &author_email,
            &message,
        )
        .await?;

        // 7. CAS update the branch ref. Map Conflict → ConcurrentCommit.
        match self
            .ref_store
            .cas_update(&account, &ref_name, prev_head, commit_oid)
            .await
        {
            Ok(()) => {}
            Err(RefStoreError::Conflict { expected, actual }) => {
                return Err(GitError::ConcurrentCommit {
                    ref_name,
                    expected,
                    actual,
                });
            }
            Err(other) => return Err(other.into()),
        }

        self.try_append_commit_index(
            &account,
            &branch,
            prev_head,
            commit_oid,
            new_tree,
            committed_at,
        )
        .await;

        if collect_snapshot_log_paths {
            self.try_append_snapshot_log(
                &account,
                &branch,
                prev_head,
                commit_oid,
                &actual_changed_paths,
            )
            .await;
        }

        // 8. Persist the new commit index. Soft-fail: a save error logs and
        //    continues — the commit itself has already succeeded; the worst
        //    case is one slow-path commit next time.
        if let Some(store) = &self.index_store {
            let new_index = CommitIndex {
                parent_oid: commit_oid,
                entries: new_index_entries,
                // Stamped from the backing file's mtime on the next load.
                saved_at_ns: None,
                commit_duration_ns: commit_started
                    .elapsed()
                    .as_nanos()
                    .min(u64::MAX as u128) as u64,
            };
            if let Err(e) = store.save(&account, &branch, &new_index).await {
                warn!("commit index save failed for {account}/{branch}: {e}");
            }
        }
        // Suppress the "fast_path_active was set but never read" lint when no
        // future code path inspects it; left in scope for diagnostics.
        let _ = fast_path_active;

        Ok(CommitResponse::Created {
            commit_oid,
            changed,
            ignored,
        })
    }
}

/// Return true iff `e` is `Error::NotFound(_)`.
fn is_not_found(e: &crate::core::errors::Error) -> bool {
    matches!(e, crate::core::errors::Error::NotFound(_))
}

async fn load_ignore_matcher(
    vfs: &Arc<dyn FileSystem>,
    account: &str,
) -> Result<IgnoreMatcher, GitError> {
    let abs = format!("/local/{}/{}", account, OVGITIGNORE_PATH);
    match vfs.read(&abs, 0, 0).await {
        Ok(bytes) => IgnoreMatcher::parse(&bytes),
        Err(e) if is_not_found(&e) => Ok(IgnoreMatcher::empty()),
        Err(e) => Err(e.into()),
    }
}

/// Project a `FileInfo` into the `(size, mtime_ns)` pair Fast Path 1 keys on.
///
/// Returns `None` when the file's `mod_time` is unrepresentable (pre-epoch
/// times wider than `i128` can hold are degenerate). A `None` here means the
/// path simply will not participate in Fast Path 1 — the slow path
/// (read+SHA-1) is taken and the cache entry is dropped, never poisoned.
fn stat_signature(info: &FileInfo) -> Option<(u64, i128)> {
    let dur = info.mod_time.duration_since(UNIX_EPOCH).ok()?;
    let nanos: i128 = dur.as_nanos() as i128;
    Some((info.size, nanos))
}
