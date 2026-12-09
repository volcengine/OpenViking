use super::HttpClient;
use crate::commands::pack;
use crate::error::Error;
use crate::output::OutputFormat;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

type Reply = (&'static str, &'static str, Vec<u8>);

async fn server(
    replies: Vec<Reply>,
    destination: PathBuf,
) -> (HttpClient, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        for (route, status, body) in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).await.unwrap() > 0);
                headers.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let line = headers.lines().next().unwrap();
            let request = line
                .split(" HTTP/")
                .next()
                .unwrap()
                .split('?')
                .next()
                .unwrap();
            assert_eq!(request, route);
            assert!(
                headers
                    .to_ascii_lowercase()
                    .contains("x-api-key: admin-key")
            );
            assert!(
                !destination.exists(),
                "backup must not publish before all downloads finish"
            );
            let length = headers
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|value| value.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            let mut request_body = vec![0; length];
            reader.read_exact(&mut request_body).await.unwrap();
            if route == "POST /api/v1/pack/backup" {
                let payload: serde_json::Value = serde_json::from_slice(&request_body).unwrap();
                assert_eq!(payload["include_vectors"], true);
                assert!(payload.get("include_account").is_none());
                if payload.get("max_part_size").is_some() {
                    assert_eq!(payload["wait"], false);
                }
            }
            drop(reader);
            stream.write_all(format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/octet-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            ).as_bytes()).await.unwrap();
            stream.write_all(&body).await.unwrap();
        }
    });
    let client = HttpClient::new(
        format!("http://{address}"),
        Some("admin-key".into()),
        None,
        None,
        None,
        5.0,
        false,
        None,
    );
    (client, task)
}

fn account() -> Vec<u8> {
    b"{\"kind\":\"openviking.account\",\"version\":1,\"account_id\":\"acme\"}\n".to_vec()
}

#[tokio::test]
async fn combined_backup_publishes_independent_account_and_single_data_file() {
    let root = tempfile::tempdir().unwrap();
    let destination = root.path().join("full");
    let data = b"independent data archive".to_vec();
    let (client, task) = server(
        vec![
            ("POST /api/v1/pack/account/backup", "200 OK", account()),
            ("POST /api/v1/pack/backup", "200 OK", data.clone()),
        ],
        destination.clone(),
    )
    .await;
    let result = client
        .backup_with_account(destination.to_str().unwrap(), true, None, false)
        .await
        .unwrap();
    task.await.unwrap();
    assert_eq!(
        std::fs::read(destination.join("account.jsonl")).unwrap(),
        account()
    );
    assert_eq!(
        std::fs::read(destination.join("data.ovpack")).unwrap(),
        data
    );
    assert_eq!(
        result["account_file"],
        destination.join("account.jsonl").to_str().unwrap()
    );
    assert_eq!(
        result["data_path"],
        destination.join("data.ovpack").to_str().unwrap()
    );
    assert_eq!(std::fs::read_dir(&destination).unwrap().count(), 2);
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
}

#[tokio::test]
async fn combined_backup_keeps_multipart_manifest_separate_and_checks_downloads() {
    let root = tempfile::tempdir().unwrap();
    let destination = root.path().join("full");
    let part = b"part contents".to_vec();
    let manifest = serde_json::to_vec(&json!({
        "kind": "openviking.ovpack.bundle",
        "format_version": 3,
        "parts": [{"filename": "part-0001.ovpack", "part_index": 1}],
    }))
    .unwrap();
    let sha = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
    let task_response = serde_json::to_vec(&json!({
        "status": "ok", "result": {
            "status": "completed", "result": {
                "bundle_id": "bundle",
                "parts": [{"filename": "part-0001.ovpack", "download_path": "/part", "sha256": sha(&part)}],
                "manifest": {"filename": "manifest.json", "download_path": "/manifest", "sha256": sha(&manifest)},
            }
        }
    })).unwrap();
    let (client, task) = server(
        vec![
            ("POST /api/v1/pack/account/backup", "200 OK", account()),
            (
                "POST /api/v1/pack/backup",
                "200 OK",
                br#"{"status":"ok","result":{"task_id":"task"}}"#.to_vec(),
            ),
            ("GET /api/v1/tasks/task", "200 OK", task_response),
            ("GET /part", "200 OK", part.clone()),
            ("GET /manifest", "200 OK", manifest.clone()),
        ],
        destination.clone(),
    )
    .await;
    let result = client
        .backup_with_account(destination.to_str().unwrap(), true, Some(256), false)
        .await
        .unwrap();
    task.await.unwrap();
    assert_eq!(result["total_parts"], 1);
    assert_eq!(
        result["data_path"],
        destination.join("data").to_str().unwrap()
    );
    assert_eq!(
        std::fs::read(destination.join("data/manifest.json")).unwrap(),
        manifest
    );
    assert_eq!(
        std::fs::read(destination.join("data/part-0001.ovpack")).unwrap(),
        part
    );
    assert!(destination.join("account.jsonl").is_file());
    assert!(!destination.join("data/account.jsonl").exists());
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
}

#[tokio::test]
async fn combined_backup_failure_never_publishes_a_partial_directory() {
    for fail_account in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let destination = root.path().join("full");
        let failure =
            br#"{"error":{"code":"FAILED_PRECONDITION","message":"backup unavailable"}}"#.to_vec();
        let replies = if fail_account {
            vec![(
                "POST /api/v1/pack/account/backup",
                "400 Bad Request",
                failure,
            )]
        } else {
            vec![
                ("POST /api/v1/pack/account/backup", "200 OK", account()),
                ("POST /api/v1/pack/backup", "400 Bad Request", failure),
            ]
        };
        let (client, task) = server(replies, destination.clone()).await;
        assert!(matches!(
            client
                .backup_with_account(destination.to_str().unwrap(), true, None, false)
                .await,
            Err(Error::Api {
                status: Some(400),
                ..
            })
        ));
        task.await.unwrap();
        assert!(!destination.exists());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }
}

#[tokio::test]
async fn combined_backup_rejects_existing_output_and_async_submission_before_http() {
    let root = tempfile::tempdir().unwrap();
    let destination = root.path().join("existing");
    std::fs::create_dir(&destination).unwrap();
    std::fs::write(destination.join("account.jsonl"), b"previous backup").unwrap();
    let client = HttpClient::new(
        "http://127.0.0.1:1",
        None,
        None,
        None,
        None,
        1.0,
        false,
        None,
    );
    assert!(matches!(
        client
            .backup_with_account(destination.to_str().unwrap(), true, None, false)
            .await,
        Err(Error::Client(_))
    ));
    assert_eq!(
        std::fs::read(destination.join("account.jsonl")).unwrap(),
        b"previous backup"
    );
    for to in [None, Some("new-backup")] {
        assert!(matches!(
            pack::backup(
                &client,
                to,
                false,
                true,
                None,
                false,
                OutputFormat::Json,
                false
            )
            .await,
            Err(Error::Client(message)) if message.contains("--wait true")
        ));
    }
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
}
