#[tokio::test]
async fn remove_account_drops_only_that_accounts_snapshots_and_index_rows() {
    use crate::git::snapshot_log::SqliteSnapshotLogStore;
    use crate::git::CommitIndexStore;

    let (dir, vfs_a, objects, refs, svc_a) = make_service("acct-a");
    let db = dir.path().join("history.db");
    let index = Arc::new(
        SqliteSnapshotLogStore::connect("test-service", db.to_str().unwrap())
            .await
            .unwrap(),
    );
    let svc_a = svc_a
        .with_commit_index(Some(index.clone()))
        .with_snapshot_log(Some(index.clone()));
    vfs_a.put("notes/one", b"one");
    let a1 = make_commit(&svc_a, "acct-a", "main", "a1").await;
    let vfs_b = MockVfs::new("acct-b");
    let svc_b = GitService::new(
        vfs_b.clone() as Arc<dyn FileSystem>,
        objects.clone(),
        refs.clone(),
    )
    .with_commit_index(Some(index.clone()))
    .with_snapshot_log(Some(index.clone()));
    vfs_b.put("notes/two", b"two");
    let b1 = make_commit(&svc_b, "acct-b", "main", "b1").await;

    svc_a.remove_account("acct-a").await.unwrap();

    assert!(!objects.exists("acct-a", &a1).await.unwrap());
    assert!(refs.read("acct-a", "refs/heads/main").await.is_err());
    assert!(index
        .get_commit("acct-a", &a1.to_string())
        .await
        .unwrap()
        .is_none());
    assert!(objects.exists("acct-b", &b1).await.unwrap());
    assert_eq!(refs.read("acct-b", "refs/heads/main").await.unwrap(), b1);
    assert!(index
        .get_commit("acct-b", &b1.to_string())
        .await
        .unwrap()
        .is_some());
    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", db.display()))
        .await
        .unwrap();
    let (rows,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM snapshot_log WHERE service_name = 'test-service' AND account = 'acct-a'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(rows, 0);
    svc_a.remove_account("acct-a").await.unwrap();
}
