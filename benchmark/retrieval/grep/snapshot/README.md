# Grep on a frozen local corpus

From an OpenViking installation with Python and SQLite FTS5 trigram support, export a **quiescent** resource directory. The exporter copies regular files, including hidden files, into a new SQLite archive. It skips symbolic links. Give the archive a new filename outside the input directory. Disk usage includes both the original file bytes and the trigram postings.

```sh
python -m openviking.storage.grep_snapshot /data/frozen/books /indexes/books-v1.sqlite
```

In a local OpenViking workspace, add the following fields to `ov.conf`. The configuration accepts one snapshot on a plaintext, single-backend local workspace. Choose an empty resource mountpoint. The service creates missing mountpoint directories and rejects symlinks along the mountpoint path. The mount only serves filesystem operations. Vector search requires a separately populated vector index for the same URIs.

```json
{
  "storage": {
    "agfs": {
      "backend": "local",
      "grep_snapshot": {
        "account": "default",
        "resource": "books",
        "file": "/indexes/books-v1.sqlite",
        "mode": "pace"
      }
    }
  },
  "grep": {"engine": "fs"}
}
```

Restart the service and query `viking://resources/books`. Reads, listings and grep see one immutable generation. A changed generation requires a remount. To refresh the corpus, export a new file, update the configuration and restart.

Both modes traverse the export in depth-first filename order, visit lines in ascending order and stop when they reach the requested match limit. Directory grep skips hidden entries and files containing NUL. The exporter treats the input as an explicit corpus and includes files regardless of Git ignore rules. The `scan` mode checks files in batches. The `pace` mode can skip files using required ASCII trigrams from concatenations of literals, dots and dot-stars. Other expressions use the ordered scan. Every candidate line still passes the RagFS regex matcher. For an eligible filesystem grep above the mount (such as `viking://resources`), VikingFS lists the live tree up to the mountpoint and delegates its subtree to native grep in traversal order. Live and snapshot hits share a match cap. The snapshot occupies its position in the live directory walk and uses the same filename order and hidden/binary rules as a direct snapshot query. Requests with per-account ACLs enabled, a content projection, a data-access scope or an allowed-file set use the existing visibility-aware traversal for ancestor searches.

Each mount shares four worker permits across reads, listings, stats and searches. Each operation entering the worker pool opens a read-only connection and checks the generation in its read transaction. The replay compares scan and indexed search on the same archive. It does not isolate worker count, connection reuse or BLOB fetch costs.

## Compare modes

Save calls as a JSON array, with each entry shaped like the example below. A list of patterns represents one agent call. Use a source checkout with the matching compiled RagFS Python binding.

```json
[{"id": 1, "args": {"uri": "viking://resources/books", "pattern": ["needle", "foo.*bar"], "case_insensitive": true}}]
```

```sh
for mode in scan pace; do
  python -m benchmark.retrieval.grep.snapshot.replay /indexes/books-v1.sqlite calls.json "$mode.json" \
    --root viking://resources/books --mode "$mode" --concurrency 16 --node-limit 10 --deadline 35
done
```

The replay measures whole calls from admission through completion at the local RagFS binding. It applies a common per-pattern match cap and depth of 10. A call exceeding the deadline is counted and then drained so its final output can still be checked. Compare `id` and `results` across the two JSON files. Each successful pattern returns a hash of the ordered file, line number and line content tuples. Failed patterns record the exception type. HTTP, authorization and agent orchestration time are outside this measurement.

To measure ancestor delegation, run the same command with `--entrypoint parent` and then `--entrypoint resource`. These two modes replay only calls originally targeting the corpus root, through `VikingFS.grep` against an isolated local workspace containing that one mounted resource. They hash full Viking URIs. The parent run targets `viking://resources`, and the resource run targets the snapshot directly. Compare their output hashes with each other. No HTTP server or account ACL is used.
