use super::HttpClient;
use crate::commands::pack;
use crate::error::Error;
use crate::output::OutputFormat;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

async fn server(expected: Value) -> (HttpClient, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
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
        assert!(headers.starts_with("POST /api/v1/pack/backup?"));
        let length = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .map(|value| value.trim().parse::<usize>().unwrap())
            })
            .unwrap();
        let mut body = vec![0; length];
        reader.read_exact(&mut body).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), expected);
        drop(reader);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\novpack")
            .await
            .unwrap();
    });
    let client = HttpClient::new(
        format!("http://{address}"),
        None,
        None,
        None,
        None,
        5.0,
        false,
        None,
    );
    (client, task)
}

#[tokio::test]
async fn backup_domains_share_one_request_and_one_file() {
    for (domain, vectors, expected) in [
        ("account", None, json!({"type": "account"})),
        (
            "account",
            Some(false),
            json!({"type": "account", "include_vectors": false}),
        ),
        ("data", Some(true), json!({"include_vectors": true})),
        ("data", Some(false), json!({"include_vectors": false})),
        ("data", None, json!({})),
    ] {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("backup.ovpack");
        let (client, task) = server(expected).await;
        pack::backup(
            &client,
            Some(path.to_str().unwrap()),
            vectors,
            domain,
            None,
            true,
            OutputFormat::Json,
            false,
        )
        .await
        .unwrap();
        task.await.unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"ovpack");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }
}

#[tokio::test]
async fn full_is_unimplemented_before_download_or_upload() {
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
    let backup = client
        .backup_ovpack(Some("missing.ovpack"), None, "full", None, false)
        .await;
    assert!(
        matches!(backup, Err(Error::Client(message)) if message.contains("full is not implemented"))
    );
    let restore = client
        .restore_ovpack("missing.ovpack", Some("full"), None, None, true, false)
        .await;
    assert!(
        matches!(restore, Err(Error::Client(message)) if message.contains("full is not implemented"))
    );
    for domain in ["", "unknown"] {
        assert!(matches!(
            client.backup_ovpack(Some("missing.ovpack"), None, domain, Some(10), false).await,
            Err(Error::Client(message)) if message.contains("Invalid OVPack type")
        ));
        assert!(matches!(
            client.restore_ovpack("missing.ovpack", Some(domain), None, None, true, false).await,
            Err(Error::Client(message)) if message.contains("Invalid OVPack type")
        ));
    }
}

#[tokio::test]
async fn account_rejects_explicit_vector_options_before_http() {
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
    assert!(
        matches!(pack::backup(&client, Some("a.ovpack"), Some(true), "account", None, true, OutputFormat::Json, false).await,
        Err(Error::Client(message)) if message.contains("--include-vectors"))
    );
    let root = tempfile::tempdir().unwrap();
    let output = root.path().join("new-directory").join("backup.ovpack");
    for max_part_size in [None, Some(10)] {
        assert!(matches!(
            client.backup_ovpack(output.to_str(), Some(true), "account", max_part_size, false).await,
            Err(Error::Client(message)) if message.contains("--include-vectors")
        ));
        assert!(!output.parent().unwrap().exists());
    }
    for (conflict, vectors) in [
        (Some("fail"), None),
        (Some("overwrite"), None),
        (Some("skip"), None),
        (None, Some("auto")),
        (None, Some("recompute")),
        (None, Some("require")),
    ] {
        assert!(matches!(
            client.restore_ovpack("missing.ovpack", Some("account"), conflict, vectors, true, false).await,
            Err(Error::Client(message)) if message.contains("not valid for --type account")
        ));
    }
}
