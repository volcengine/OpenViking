use std::time::Duration;
use tokio::time::Instant;

/// One budget for an entire operation, including all parts and retries.
pub(super) struct DownloadLimiter {
    bytes_per_second: Option<f64>,
    next: Option<Instant>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::HttpClient;
    use crate::error::Error;
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Each response opens a new connection; optional delay simulates a stalled body.
    async fn server(responses: Vec<(Vec<u8>, Duration)>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for (body, delay) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![0; 8192];
                socket.read(&mut request).await.unwrap();
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                tokio::time::sleep(delay).await;
                let _ = socket.write_all(&body).await;
            }
        });
        (url, task)
    }

    #[tokio::test]
    async fn capped_single_download_outlasts_total_timeout_and_zero_restores_default() {
        let body = vec![42; 40_000];
        let (url, server) = server(vec![(body.clone(), Duration::ZERO)]).await;
        let client = HttpClient::new(url, None, None, None, None, 0.2, false, None)
            .with_pack_download_mbps(0.1)
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.ovpack");
        let start = Instant::now();
        client
            .backup_ovpack(Some(path.to_str().unwrap()), false, None, false)
            .await
            .unwrap();
        assert!(start.elapsed() >= Duration::from_millis(400));
        assert_eq!(std::fs::read(&path).unwrap(), body);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        let client = client.with_pack_download_mbps(0.0).unwrap();
        assert!(client.pack_download_http.is_none());
        assert!(client.pack_download_bytes_per_second.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn capped_bundle_counts_retry_parts_and_manifest_and_preserves_checksums() {
        let part = vec![7; 12_000];
        let manifest = vec![9; 8_000];
        let sha = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
        let bundle = serde_json::json!({
            "status": "completed", "result": {
                "bundle_id": "bundle",
                "parts": [
                    {"filename":"part-0001.ovpack","download_path":"/part1","sha256":sha(&part)},
                    {"filename":"part-0002.ovpack","download_path":"/part2","sha256":sha(&part)}
                ],
                "manifest":{"filename":"manifest.json","download_path":"/manifest","sha256":sha(&manifest)}
            }
        });
        let (url, server) = server(vec![
            (br#"{"task_id":"task"}"#.to_vec(), Duration::ZERO),
            (
                serde_json::to_vec(&serde_json::json!({"status":"success","result":bundle}))
                    .unwrap(),
                Duration::ZERO,
            ),
            (vec![0; part.len()], Duration::ZERO), // checksum mismatch triggers retry
            (part.clone(), Duration::ZERO),
            (part.clone(), Duration::ZERO),
            (manifest.clone(), Duration::ZERO),
        ])
        .await;
        let client = HttpClient::new(url, None, None, None, None, 2.0, false, None)
            .with_pack_download_mbps(0.1)
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let start = Instant::now();
        let result = client
            .export_ovpack(
                "viking://resources",
                Some(directory.path().to_str().unwrap()),
                false,
                Some(256_000_000),
                false,
            )
            .await
            .unwrap();
        // 44,000 bytes / 100,000 bytes/s + 200 ms retry backoff.
        assert!(start.elapsed() >= Duration::from_millis(640));
        assert_eq!(result["total_parts"], 2);
        for filename in ["part-0001.ovpack", "part-0002.ovpack"] {
            assert_eq!(
                std::fs::read(directory.path().join(filename)).unwrap(),
                part
            );
        }
        assert_eq!(
            std::fs::read(directory.path().join("manifest.json")).unwrap(),
            manifest
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 3);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn capped_download_times_out_on_stalled_read_and_keeps_existing_file() {
        let (url, server) = server(vec![(vec![42; 100], Duration::from_millis(300))]).await;
        let client = HttpClient::new(url, None, None, None, None, 0.1, false, None)
            .with_pack_download_mbps(0.1)
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.ovpack");
        std::fs::write(&path, b"previous").unwrap();
        let error = client
            .backup_ovpack(Some(path.to_str().unwrap()), false, None, false)
            .await
            .unwrap_err();
        assert!(matches!(error, Error::Timeout(_)));
        assert_eq!(std::fs::read(&path).unwrap(), b"previous");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        server.await.unwrap();
    }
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
