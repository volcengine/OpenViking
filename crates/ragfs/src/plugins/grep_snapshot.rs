//! Read-only corpus snapshots. Both grep modes verify the original lines in row-id
//! (export traversal) order. FTS postings are only a necessary-condition filter.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use async_trait::async_trait;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row};
use tokio::sync::{oneshot, Semaphore};

use crate::core::filesystem::{
    apply_read_dir_options, compile_grep_regex, is_excluded_path, relative_depth,
    relative_match_file, validate_virtual_path,
};
use crate::core::{
    ConfigParameter, Error, FileInfo, FileSystem, GrepMatch, GrepOptions, GrepResult, ListSortBy,
    PluginConfig, Result, ServicePlugin, SortOrder, WriteFlag,
};

fn db_err(error: rusqlite::Error) -> Error {
    Error::plugin(format!("grep snapshot: {error}"))
}

fn open(path: &Path) -> Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(db_err)
}

fn generation(db: &Connection) -> Result<String> {
    db.query_row("SELECT generation FROM snapshot WHERE version=1", [], |r| {
        r.get(0)
    })
    .map_err(db_err)
}

fn normalized(path: &str) -> Result<String> {
    validate_virtual_path(path)?;
    Ok(format!("/{}", path.trim_matches('/')))
}

fn info(row: &Row<'_>) -> rusqlite::Result<FileInfo> {
    let dir = row.get::<_, bool>(1)?;
    Ok(FileInfo::new(
        row.get(0)?,
        row.get(2)?,
        if dir { 0o555 } else { 0o444 },
        UNIX_EPOCH
            .checked_add(Duration::from_secs(row.get(3)?))
            .unwrap_or(UNIX_EPOCH),
        dir,
    ))
}

fn stat(db: &Connection, path: &str) -> Result<FileInfo> {
    db.query_row(
        "SELECT name,directory,coalesce(length(body),0),mtime FROM nodes WHERE path=?",
        [path],
        info,
    )
    .optional()
    .map_err(db_err)?
    .ok_or_else(|| Error::not_found(path))
}

// Restrict extraction to concatenated literals, dots and dot-stars. In particular,
// optional groups, alternation, inline flags and escapes must use the scan path.
fn mandatory_grams(pattern: &str) -> Option<String> {
    let plain = pattern.replace(".*", ".");
    if !plain
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b" ._:-/".contains(&b))
    {
        return None;
    }
    let mut grams = Vec::new();
    for word in plain
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 3)
    {
        for start in [0, (word.len() - 3) / 2, word.len() - 3] {
            let gram = word[start..start + 3].to_ascii_lowercase();
            if !grams.contains(&gram) {
                grams.push(gram);
            }
            if grams.len() == 9 {
                break;
            }
        }
        if grams.len() == 9 {
            break;
        }
    }
    (!grams.is_empty()).then(|| {
        grams
            .iter()
            .map(|g| format!(r#""{g}""#))
            .collect::<Vec<_>>()
            .join(" AND ")
    })
}

const SCAN: &str = "SELECT path,body FROM nodes
    WHERE id BETWEEN ?1 AND ?2 AND directory=0 ORDER BY id";
const SEARCH_POSTINGS: &str = "SELECT n.path,n.body FROM grams
    JOIN nodes n ON n.id=grams.rowid
    WHERE grams MATCH ?3 AND grams.rowid BETWEEN ?1 AND ?2 ORDER BY grams.rowid";

// The exporter assigns consecutive IDs to each subtree before visiting siblings.
fn subtree(db: &Connection, root: &str) -> Result<(i64, i64, bool)> {
    let (first, dir): (i64, bool) = db
        .query_row(
            "SELECT id,directory FROM nodes WHERE path=?",
            [root],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_err)?
        .ok_or_else(|| Error::not_found(root))?;
    let last = if !dir {
        first
    } else if root == "/" {
        db.query_row("SELECT max(id) FROM nodes", [], |r| r.get(0))
            .map_err(db_err)?
    } else {
        // '/' sorts immediately before '0' under SQLite's binary collation.
        db.query_row(
            "SELECT coalesce(max(id),?1) FROM nodes
                      WHERE path>=?2 AND path<?3",
            rusqlite::params![first, format!("{root}/"), format!("{root}0")],
            |r| r.get(0),
        )
        .map_err(db_err)?
    };
    Ok((first, last, dir))
}

struct Snapshot {
    file: PathBuf,
    generation: String,
    pace: bool,
    workers: Arc<Semaphore>,
}

impl Snapshot {
    async fn run<T, F>(&self, job: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection, oneshot::Sender<()>) -> Result<T> + Send + 'static,
    {
        let permit = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| Error::plugin(e.to_string()))?;
        let file = self.file.clone();
        let expected = self.generation.clone();
        let (cancel, _receiver) = oneshot::channel();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let db = open(&file)?;
            db.execute_batch("BEGIN").map_err(db_err)?;
            if generation(&db)? != expected {
                return Err(Error::plugin("snapshot changed; remount required"));
            }
            job(&db, cancel)
        })
        .await
        .map_err(|e| Error::plugin(e.to_string()))?
    }
}

fn read_only<T>(path: &str) -> Result<T> {
    Err(Error::PermissionDenied(format!(
        "read-only snapshot: {path}"
    )))
}

#[async_trait]
impl FileSystem for Snapshot {
    async fn create(&self, path: &str) -> Result<()> {
        read_only(path)
    }
    async fn mkdir(&self, path: &str, _: u32) -> Result<()> {
        read_only(path)
    }
    async fn remove(&self, path: &str) -> Result<()> {
        read_only(path)
    }
    async fn remove_all(&self, path: &str) -> Result<()> {
        read_only(path)
    }
    async fn write(&self, path: &str, _: &[u8], _: u64, _: WriteFlag) -> Result<u64> {
        read_only(path)
    }
    async fn rename(&self, path: &str, _: &str) -> Result<()> {
        read_only(path)
    }
    async fn chmod(&self, path: &str, _: u32) -> Result<()> {
        read_only(path)
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let path = normalized(path)?;
        self.run(move |db, _| stat(db, &path)).await
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let path = normalized(path)?;
        self.run(move |db, _| {
            let f = stat(db, &path)?;
            if f.is_dir {
                return Err(Error::IsADirectory(path));
            }
            if offset >= f.size {
                return Ok(Vec::new());
            }
            let remaining = f.size - offset;
            let len = if size == 0 {
                remaining
            } else {
                remaining.min(size)
            };
            db.query_row(
                "SELECT substr(body,?2,?3) FROM nodes WHERE path=?1",
                rusqlite::params![path, offset + 1, len],
                |r| r.get(0),
            )
            .map_err(db_err)
        })
        .await
    }

    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<ListSortBy>,
        sort_order: Option<SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        let path = normalized(path)?;
        self.run(move |db, _| {
            if !stat(db, &path)?.is_dir {
                return Err(Error::NotADirectory(path));
            }
            let sql =
                "SELECT name,directory,coalesce(length(body),0),mtime FROM nodes WHERE parent=?";
            let mut stmt = db.prepare(sql).map_err(db_err)?;
            let entries = stmt
                .query_map([path], info)
                .map_err(db_err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_err)?;
            Ok(apply_read_dir_options(
                entries, offset, limit, sort_by, sort_order,
            ))
        })
        .await
    }

    async fn grep(
        &self,
        path: &str,
        pattern: &str,
        options: GrepOptions<'_>,
    ) -> Result<GrepResult> {
        let root = normalized(path)?;
        if options.node_limit == Some(0) {
            return Ok(GrepResult::new());
        }
        let re = compile_grep_regex(pattern, options.case_insensitive)?;
        let grams = mandatory_grams(pattern);
        let plain_regex = grams.is_some();
        let grams = if self.pace { grams } else { None };
        let exclude = options.exclude_path.map(normalized).transpose()?;
        let limit = options.node_limit.unwrap_or(usize::MAX);
        let depth = options.level_limit;
        let recursive = options.recursive;
        let (before, after) = (options.before_context, options.after_context);
        self.run(move |db, cancel| {
            let (first, last, dir) = subtree(db, &root)?;
            let mut out = GrepResult::new();
            let sql = if grams.is_some() {
                SEARCH_POSTINGS
            } else {
                SCAN
            };
            let mut stmt = db.prepare(sql).map_err(db_err)?;
            let mut start = first;
            let mut width = 4096;
            while start <= last {
                if cancel.is_closed() {
                    return Err(Error::invalid_operation("grep cancelled"));
                }
                let end = last.min(start + width - 1);
                let mut rows = if let Some(ref grams) = grams {
                    stmt.query(rusqlite::params![start, end, grams])
                } else {
                    stmt.query([start, end])
                }
                .map_err(db_err)?;
                while let Some(row) = rows.next().map_err(db_err)? {
                    if cancel.is_closed() {
                        return Err(Error::invalid_operation("grep cancelled"));
                    }
                    let file: String = row.get(0).map_err(db_err)?;
                    if !is_excluded_path(&file, &root) {
                        continue;
                    }
                    let rel = relative_match_file(&root, &file);
                    if exclude
                        .as_deref()
                        .is_some_and(|e| is_excluded_path(&file, e))
                        || (dir && rel.split('/').any(|s| s.starts_with('.')))
                        || (!recursive && relative_depth(&rel) > 1)
                        || depth.is_some_and(|d| relative_depth(&rel) > d)
                    {
                        continue;
                    }
                    let body = row
                        .get_ref(1)
                        .map_err(db_err)?
                        .as_blob()
                        .map_err(|e| Error::plugin(e.to_string()))?;
                    if body.contains(&0) {
                        continue;
                    }
                    let text = String::from_utf8_lossy(body);
                    if plain_regex && !re.is_match(&text) {
                        continue;
                    }
                    let lines: Vec<_> = text.lines().collect();
                    for (i, line) in lines.iter().enumerate() {
                        if re.is_match(line) {
                            out.matches.push(GrepMatch::from_lines(
                                rel.clone(),
                                &lines,
                                i,
                                before,
                                after,
                            ));
                            out.count += 1;
                            if out.count == limit {
                                return Ok(out);
                            }
                        }
                    }
                }
                start = end + 1;
                width = (width * 4).min(65536);
            }
            Ok(out)
        })
        .await
    }
}

/// Mount a versioned local corpus archive for read-only retrieval.
pub struct GrepSnapshotPlugin;

#[async_trait]
impl ServicePlugin for GrepSnapshotPlugin {
    fn name(&self) -> &str {
        "grep_snapshot"
    }
    fn readme(&self) -> &str {
        "Read-only SQLite corpus snapshot with ordered scan and PACE grep."
    }
    fn config_params(&self) -> &[ConfigParameter] {
        &[]
    }
    async fn validate(&self, config: &PluginConfig) -> Result<()> {
        if config
            .params
            .get("file")
            .and_then(|v| v.as_string())
            .is_none()
        {
            return Err(Error::plugin("snapshot file is required"));
        }
        if !matches!(
            config.params.get("mode").and_then(|v| v.as_string()),
            None | Some("scan" | "pace")
        ) {
            return Err(Error::plugin("snapshot mode must be scan or pace"));
        }
        Ok(())
    }
    async fn initialize(&self, config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        self.validate(&config).await?;
        let file = PathBuf::from(config.params["file"].as_string().unwrap()).canonicalize()?;
        let generation = generation(&open(&file)?)?;
        let pace = config.params.get("mode").and_then(|v| v.as_string()) != Some("scan");
        Ok(Box::new(Snapshot {
            file,
            generation,
            pace,
            workers: Arc::new(Semaphore::new(4)),
        }))
    }
}
