use ragfs::core::AtomicWriteCondition::*;
#[cfg(unix)]
use ragfs::plugins::LocalFileSystem;
use ragfs::plugins::MemFileSystem;
use ragfs::{Error, FileSystem};

#[tokio::test]
async fn memory_versions_are_invalidated_only_by_successful_mutations() {
    let fs = MemFileSystem::new();
    assert!(fs.write_atomic("/task", b"original", Absent).await.unwrap());
    let (data, original) = fs.read_versioned("/task").await.unwrap();
    assert_eq!(data, b"original");
    assert!(!fs
        .write_atomic("/task", b"duplicate", Absent)
        .await
        .unwrap());
    assert!(fs
        .write_atomic("/task", b"original", Matches(&original))
        .await
        .unwrap());
    assert!(!fs.remove_versioned("/task", &original).await.unwrap());
    let (_, current) = fs.read_versioned("/task").await.unwrap();
    assert!(fs.remove_versioned("/task", &current).await.unwrap());
    assert!(matches!(
        fs.read_versioned("/task").await,
        Err(Error::NotFound(_))
    ));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_replacement_does_not_mutate_open_readers() {
    use std::io::Read;

    let dir = tempfile::tempdir().unwrap();
    let fs = LocalFileSystem::new(dir.path().to_str().unwrap()).unwrap();
    assert!(fs.write_atomic("/task", b"original", Any).await.unwrap());
    let mut reader = std::fs::File::open(dir.path().join("task")).unwrap();
    let (_, original) = fs.read_versioned("/task").await.unwrap();
    assert!(fs
        .write_atomic("/task", b"new", Matches(&original))
        .await
        .unwrap());
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"original");
    assert_eq!(fs.read_versioned("/task").await.unwrap().0, b"new");
}
