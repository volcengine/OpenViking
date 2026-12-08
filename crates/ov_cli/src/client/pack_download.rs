use std::time::Duration;
use tokio::time::Instant;

/// One budget for an entire operation, including all parts and retries.
pub(super) struct DownloadLimiter {
    bytes_per_second: Option<f64>,
    next: Option<Instant>,
}

impl DownloadLimiter {
    pub(super) fn new(bytes_per_second: Option<f64>) -> Self {
        Self {
            bytes_per_second,
            next: None,
        }
    }

    pub(super) fn slice_size(&self) -> usize {
        self.bytes_per_second
            .map(|rate| (rate * 0.1).clamp(1.0, 65_536.0) as usize)
            .unwrap_or(usize::MAX)
    }

    pub(super) async fn consume(&mut self, bytes: usize) {
        if let Some(rate) = self.bytes_per_second {
            let now = Instant::now();
            // Idle time does not accumulate credit for a subsequent burst.
            let deadline =
                self.next.unwrap_or(now).max(now) + Duration::from_secs_f64(bytes as f64 / rate);
            self.next = Some(deadline);
            tokio::time::sleep_until(deadline).await;
        }
    }
}
