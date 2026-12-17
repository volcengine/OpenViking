use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::types::{GrepContextLine, GrepMatch, GrepResult};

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
/// Shared by the s3fs sliding-window file streams and the localfs parallel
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
