use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use grep_regex::RegexMatcher;
use tokio::sync::Semaphore;

use crate::plugins::LocalFileSystem;

use super::errors::{Error, Result};
use super::filesystem::{is_excluded_path, is_internal_grep_name, FileSystem};
use super::mountable::MountableFS;
use super::types::{
    GrepContentCallback, GrepContextLine, GrepFilesResult, GrepMatch, GrepOptions, GrepResult,
};

tokio::task_local! {
    // Keep batch policy across mounted wrappers without exposing it in GrepOptions.
    pub(crate) static CANDIDATE_SCAN: bool;
    static CANDIDATE_MATCHER: (String, bool, RegexMatcher);
}

/// Reuse the serial batch matcher only for the pattern and options it was built for.
pub(crate) fn candidate_matcher(pattern: &str, case_insensitive: bool) -> Option<RegexMatcher> {
    CANDIDATE_MATCHER
        .try_with(|(source, ignore_case, matcher)| {
            (source == pattern && *ignore_case == case_insensitive).then(|| matcher.clone())
        })
        .ok()
        .flatten()
}

pub(crate) fn is_candidate_scan() -> bool {
    CANDIDATE_SCAN.try_get().unwrap_or(false)
}

/// Apply the batch policy only to file reads and content transformations.
pub(crate) fn read_or_skip<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if is_candidate_scan() => {
            tracing::debug!(%error, "candidate grep could not load file content");
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[derive(Default)]
struct GrepExecutionState {
    out: GrepFilesResult,
    error: Option<Error>,
    next: usize,
}

/// Shared per-file execution, counting and stopping for NAS and candidate workers.
/// Workers scan outside the lock and submit results as soon as the scan completes.
pub(crate) struct GrepExecution {
    limit: usize,
    files_with_matches: bool,
    stopped: AtomicBool,
    state: Mutex<GrepExecutionState>,
}

impl GrepExecution {
    pub(crate) fn new(limit: usize, files_with_matches: bool) -> Self {
        Self {
            limit,
            files_with_matches,
            stopped: AtomicBool::new(limit == 0),
            state: Mutex::new(GrepExecutionState::default()),
        }
    }

    pub(crate) fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    fn claim(&self, total: usize) -> Option<usize> {
        let mut state = self.state.lock().unwrap();
        if self.stopped() || state.next >= total {
            return None;
        }
        let index = state.next;
        state.next += 1;
        Some(index)
    }

    pub(crate) fn fail(&self, error: Error) {
        let mut state = self.state.lock().unwrap();
        state.error.get_or_insert(error);
        self.stopped.store(true, Ordering::Release);
    }

    fn begin(&self) -> Option<usize> {
        let mut state = self.state.lock().unwrap();
        if self.stopped() {
            return None;
        }
        state.out.files_scanned += 1;
        let remaining = self.limit - state.out.result.count;
        Some(if self.files_with_matches {
            remaining.min(1)
        } else {
            remaining
        })
    }

    pub(crate) fn process(&self, scan: impl FnOnce(usize) -> Result<Vec<GrepMatch>>) -> bool {
        let Some(remaining) = self.begin() else {
            return false;
        };
        let matches = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scan(remaining)))
            .unwrap_or_else(|_| Err(Error::internal("grep worker panicked")));
        self.complete(matches)
    }

    fn complete(&self, matches: Result<Vec<GrepMatch>>) -> bool {
        let mut state = self.state.lock().unwrap();
        match matches {
            Ok(matches) => {
                let remaining = self.limit - state.out.result.count;
                state
                    .out
                    .result
                    .matches
                    .extend(matches.into_iter().take(remaining));
                state.out.result.count = state.out.result.matches.len();
            }
            Err(error) => {
                state.error.get_or_insert(error);
            }
        }
        let stopped = state.error.is_some() || state.out.result.count >= self.limit;
        self.stopped.store(stopped, Ordering::Release);
        !stopped
    }

    /// Called after all workers have finished, while the reservation is still held.
    pub(crate) fn finish(&self) -> Result<GrepFilesResult> {
        let mut state = self.state.lock().unwrap();
        match state.error.take() {
            Some(error) => Err(error),
            None => Ok(std::mem::take(&mut state.out)),
        }
    }
}

pub(super) struct LocalGrepCandidate {
    pub actual: PathBuf,
    pub relative: String,
    pub input: String,
    pub decrypt_callbacks: Vec<GrepContentCallback>,
}

/// Scan candidate files, parallelizing only when all their mounts enable LocalFS grep.
pub(crate) async fn grep_files<F: FileSystem + ?Sized>(
    fs: &F,
    mountable: Option<&MountableFS>,
    paths: &[String],
    pattern: &str,
    options: GrepOptions<'_>,
) -> Result<GrepFilesResult> {
    let limit = options.node_limit.unwrap_or(usize::MAX);
    if limit == 0 {
        return Ok(GrepFilesResult::default());
    }
    // Validate before any candidate can be skipped for a read failure.
    let matcher = LocalFileSystem::grep_line_matcher(pattern, options.case_insensitive)?;
    let paths: Vec<_> = paths
        .iter()
        .filter(|path| {
            !is_internal_grep_name(path.rsplit('/').next().unwrap_or(path))
                && !options
                    .exclude_path
                    .is_some_and(|exclude| is_excluded_path(path, exclude))
        })
        .map(String::as_str)
        .collect();
    // Explicit candidates need no traversal, and a zero depth keeps directory
    // paths from being expanded by the mounted backend's grep.
    let options = GrepOptions {
        recursive: false,
        exclude_path: None,
        level_limit: Some(0),
        before_context: if options.files_with_matches { 0 } else { options.before_context },
        after_context: if options.files_with_matches { 0 } else { options.after_context },
        ..options
    };
    let requested = LocalFileSystem::grep_walk_threads(options.max_threads)
        .min(options.max_threads.unwrap_or(usize::MAX))
        .min(paths.len());
    if let Some(mountable) = mountable.filter(|_| requested > 1) {
        if let Some(candidates) = mountable
            .prepare_parallel_grep(&paths)
            .await
        {
            return grep_local_candidates(candidates, matcher, options, requested, limit).await;
        }
    }

    CANDIDATE_MATCHER
        .scope((pattern.to_owned(), options.case_insensitive, matcher), async {
            let execution = GrepExecution::new(limit, options.files_with_matches);
            for path in paths {
                let Some(remaining) = execution.begin() else {
                    break;
                };
                let grep = fs.grep(path, pattern, GrepOptions {
                    node_limit: Some(remaining),
                    ..options
                });
                let result = CANDIDATE_SCAN
                    .scope(true, grep)
                    .await
                    .map(|result| candidate_matches(path, result.matches));
                if !execution.complete(result) {
                    break;
                }
            }
            execution.finish()
        })
        .await
}

fn candidate_matches(path: &str, mut matches: Vec<GrepMatch>) -> Vec<GrepMatch> {
    for hit in &mut matches {
        hit.file = path.to_owned();
    }
    matches
}

/// Bounded admission for candidate grep blocking tasks.
///
/// Parallel candidate grep still needs one Tokio blocking worker per active
/// batch while its scoped workers open files directly. Keep this service's
/// share bounded so bursts cannot occupy the shared 512-thread blocking pool
/// and starve metadata/data operations or other tenants.
const CANDIDATE_GREP_IO_BUDGET: usize = 32;
static CANDIDATE_GREP_IO: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(CANDIDATE_GREP_IO_BUDGET)));

async fn grep_local_candidates(
    paths: Vec<LocalGrepCandidate>,
    matcher: RegexMatcher,
    options: GrepOptions<'_>,
    requested: usize,
    limit: usize,
) -> Result<GrepFilesResult> {
    let permit = CANDIDATE_GREP_IO
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| Error::internal("candidate grep I/O budget closed"))?;
    let reservation = GrepThreadReservation::acquire(requested);
    let threads = reservation.threads();
    let callbacks = options.content_callbacks.to_vec();
    let options = GrepOptions {
        content_callbacks: &[],
        exclude_path: None,
        ..options
    };
    // Workers open local files directly; they do not submit I/O to the blocking pool.
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let _reservation = reservation;
        let execution = GrepExecution::new(limit, options.files_with_matches);
        let work = || CANDIDATE_SCAN.sync_scope(true, || {
            let matcher = matcher.clone();
            let mut searcher = None;
            while let Some(index) = execution.claim(paths.len()) {
                let path = &paths[index];
                if !execution.process(|remaining| {
                    let merged_callbacks;
                    let callbacks = if path.decrypt_callbacks.is_empty() {
                        callbacks.as_slice()
                    } else {
                        // Match EncryptionWrappedFS: decrypt before caller transformations.
                        merged_callbacks = path
                            .decrypt_callbacks
                            .iter()
                            .chain(&callbacks)
                            .cloned()
                            .collect::<Vec<_>>();
                        merged_callbacks.as_slice()
                    };
                    LocalFileSystem::grep_candidate_path(
                        &mut searcher,
                        &matcher,
                        &path.actual,
                        &path.relative,
                        GrepOptions {
                            content_callbacks: callbacks,
                            ..options
                        },
                        remaining,
                    )
                    .map(|matches| candidate_matches(&path.input, matches))
                }) {
                    break;
                }
            }
        });
        std::thread::scope(|scope| {
            for _ in 1..threads {
                if let Err(error) = std::thread::Builder::new().spawn_scoped(scope, &work) {
                    execution.fail(Error::from(error));
                    break;
                }
            }
            work();
        });
        execution.finish()
    })
    .await
    .map_err(|_| Error::internal("grep worker panicked"))?
}

/// Collects ordered line events into grep matches with optional context.
pub(crate) struct GrepLineCollector<'a> {
    file: String,
    size: u64,
    last_line: Option<u64>,
    before_context: usize,
    after_context: usize,
    limit: usize,
    history: VecDeque<GrepContextLine>,
    pending_after: VecDeque<usize>,
    result: &'a mut GrepResult,
}

impl<'a> GrepLineCollector<'a> {
    pub(crate) fn new(
        file: String,
        size: u64,
        before_context: usize,
        after_context: usize,
        limit: usize,
        result: &'a mut GrepResult,
    ) -> Self {
        Self {
            file,
            size,
            last_line: None,
            before_context,
            after_context,
            limit,
            history: VecDeque::with_capacity(before_context),
            pending_after: VecDeque::new(),
            result,
        }
    }

    pub(crate) fn consume_line(
        &mut self,
        file: &str,
        line: GrepContextLine,
        is_match: bool,
    ) -> bool {
        if self.file != file
            || self
                .last_line
                .is_some_and(|last_line| line.line != last_line + 1)
        {
            self.file.clear();
            self.file.push_str(file);
            self.break_context();
        }
        self.last_line = Some(line.line);

        for &match_index in &self.pending_after {
            self.result.matches[match_index]
                .after_context
                .as_mut()
                .expect("after context is initialized when requested")
                .push(line.clone());
        }
        while self.pending_after.front().is_some_and(|&match_index| {
            self.result.matches[match_index]
                .after_context
                .as_ref()
                .is_some_and(|context| context.len() >= self.after_context)
        }) {
            self.pending_after.pop_front();
        }

        if is_match && self.result.count < self.limit {
            let match_index = self.result.matches.len();
            self.result.matches.push(GrepMatch {
                file: self.file.clone(),
                size: self.size,
                line: line.line,
                content: line.content.clone(),
                before_context: (self.before_context > 0)
                    .then(|| self.history.iter().cloned().collect()),
                after_context: (self.after_context > 0).then(Vec::new),
            });
            self.result.count += 1;
            if self.after_context > 0 {
                self.pending_after.push_back(match_index);
            }
        }

        if self.before_context > 0 {
            self.history.push_back(line);
            if self.history.len() > self.before_context {
                self.history.pop_front();
            }
        }

        !self.limit_reached()
    }

    pub(crate) fn break_context(&mut self) {
        self.history.clear();
        self.pending_after.clear();
        self.last_line = None;
    }

    pub(crate) fn limit_reached(&self) -> bool {
        self.result.count >= self.limit && self.pending_after.is_empty()
    }
}

/// Default concurrency window for parallel grep implementations.
///
/// Shared by candidate-file scans, s3fs sliding-window file streams and the localfs parallel
/// directory walk (enabled for NAS-backed mounts). Derived from available
/// parallelism (cores * 2) and clamped to a range that behaves well on both
/// small and large hosts.
pub(crate) fn default_grep_concurrency() -> usize {
    std::thread::available_parallelism()
        .map(|n| (n.get() * 2).clamp(16, 80))
        .unwrap_or(16)
}

/// Tier thresholds for the process-wide OS-thread budget of parallel greps.
///
/// Below `GREP_THREADS_NORMAL` a new walk keeps its full per-request window;
/// between the two tiers it is halved; at or above `GREP_THREADS_HARD` it is
/// quartered. This keeps a burst of concurrent greps from each multiplying
/// their own window into unbounded thread fan-out.
const GREP_THREADS_NORMAL: usize = 512;
const GREP_THREADS_HARD: usize = 1024;

/// OS threads currently reserved by in-flight parallel grep walks.
static ACTIVE_GREP_THREADS: AtomicUsize = AtomicUsize::new(0);

/// Thread count a new walk may use given the threads already reserved.
fn scale_grep_threads(active: usize, requested: usize) -> usize {
    if active < GREP_THREADS_NORMAL {
        requested
    } else if active < GREP_THREADS_HARD {
        (requested / 2).max(1)
    } else {
        (requested / 4).max(1)
    }
}

/// RAII reservation of OS threads for one parallel grep walk.
///
/// `acquire` atomically reads the process-wide in-flight thread total and adds
/// the (possibly reduced) window, so concurrent greps are serialized against
/// the tier thresholds instead of all observing the same stale count. Dropping
/// the guard releases the reservation when the walk finishes.
pub(crate) struct GrepThreadReservation {
    threads: usize,
}

impl GrepThreadReservation {
    pub(crate) fn acquire(requested: usize) -> Self {
        let requested = requested.max(1);
        loop {
            let active = ACTIVE_GREP_THREADS.load(Ordering::Acquire);
            let threads = scale_grep_threads(active, requested);
            if ACTIVE_GREP_THREADS
                .compare_exchange_weak(
                    active,
                    active + threads,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_ok()
            {
                return Self { threads };
            }
        }
    }

    pub(crate) fn threads(&self) -> usize {
        self.threads
    }
}

impl Drop for GrepThreadReservation {
    fn drop(&mut self) {
        ACTIVE_GREP_THREADS.fetch_sub(self.threads, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::scale_grep_threads;

    #[test]
    fn test_scale_grep_threads_tiers() {
        // Below the normal tier the full window is kept.
        assert_eq!(scale_grep_threads(0, 80), 80);
        assert_eq!(scale_grep_threads(511, 80), 80);
        // Between the tiers the window is halved.
        assert_eq!(scale_grep_threads(512, 80), 40);
        assert_eq!(scale_grep_threads(1023, 80), 40);
        // At or above the hard tier it is quartered.
        assert_eq!(scale_grep_threads(1024, 80), 20);
        assert_eq!(scale_grep_threads(10_000, 80), 20);
        // Small windows never collapse to zero.
        assert_eq!(scale_grep_threads(512, 1), 1);
        assert_eq!(scale_grep_threads(1024, 3), 1);
    }
}
