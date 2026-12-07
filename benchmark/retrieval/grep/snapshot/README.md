# Grep on a frozen local corpus

Export a **quiescent** resource directory with Python and SQLite with FTS5 trigram support. The exporter copies regular files, including hidden files, into a new SQLite archive. It skips symbolic links. Give the archive a new filename outside the input directory. Disk usage includes both the original file bytes and the trigram postings.

```sh
python benchmark/retrieval/grep/snapshot/build.py /data/frozen/books /indexes/books-v1.sqlite
```

In a local OpenViking workspace, add the following fields to `ov.conf`. Use an empty resource mountpoint in a plaintext workspace with a single local storage backend. The service creates the mountpoint if needed. The mount only serves filesystem operations. Vector search requires a separately populated vector index for the same URIs.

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

Both modes traverse the export in depth-first filename order, visit lines in ascending order and stop when they reach the requested match limit. Directory grep skips hidden entries and files containing NUL. The exporter treats the input as an explicit corpus and includes files regardless of Git ignore rules. The `scan` mode checks files in batches. The `pace` mode can skip files using required ASCII trigrams from concatenations of literals, dots and dot-stars. Other expressions use the ordered scan. Every candidate line still passes the RagFS regex matcher. A query above the mount uses VikingFS directory traversal. Scoped requests use the existing authorization and content projection paths.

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
