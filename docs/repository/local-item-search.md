# Local Item Search

OpenViking can return one directory Item for evidence retrieved from its members. Local storage already indexes member URIs. The earlier local implementation opened a separate declaration store and read every scored member from the primary store to recover its URI.

## Declaration and index ownership

The native Catalog stores an explicit declaration under a reserved versioned prefix in the collection's existing KV store. The key identifies the account and canonical root URI. The value holds its UUID and its own attributes. A repeated declaration returns the original UUID. Attributes belong to that root, and members may contribute to every declared ancestor according to union inheritance.

The existing vector store, field schema, and index snapshot format carry the same candidate data. The Item query builds a reverse projection from the current URI postings on first use. Native vector mutations update the projection together with the scalar index under its writer lock. Publishing a replacement index discards the old projection, and the next Item query derives the new one. Reopening a collection or replacing its index preserves the Catalog prefix. Dropping the collection removes the prefix together with its store. Keys from preview builds that used a separate Catalog database are outside this format.

Native snapshots written by preview builds that split path values at semicolons can contain truncated URI postings. Opening one preserves the old postings. Updating an affected record or rebuilding the scalar index from the stored candidate rows restores the full URI. The repair survives the next snapshot.

OVPack restores files and, when present, portable vector records. Explicit Item declarations stay in the source collection's Catalog, including root UUIDs and attributes. Importing an OVPack into an empty collection starts with an empty Item Catalog, with or without a vector snapshot.

## Retrieval

The native Flat scorer visits eligible rows in index order. The existing account, path, and ACL predicates constrain this visit. Member filters narrow the candidate bitmap first. Small candidate sets check the attributes of their declared ancestors directly. Wider searches can narrow the bitmap with root attributes before scoring. Each group must satisfy the complete filter for that member. Ancestor lookup uses the in-memory URI projection and a read view of the sparse Catalog. The scorer contributes each eligible member score to its groups directly. Only the returned groups and their bounded evidence are sorted and serialized. Filter-only queries use the same candidate and group predicates with zero scores.

This follows the explicit declaration and recall aggregation model used by the [Item Search protocol](../en/api/06-retrieval.md#item-search-preview). The native local path also serves Item requests when optional cuVS is configured, since the local index maintains its CPU representation. The existing keyword capability boundary applies.

## Lifecycle and validation

Directory mutations maintain the local declarations under the existing path lease. A move first copies the files under the path lease. One batch in the existing store replaces the vectors, moves the declarations, records the replay deltas and marks the source for cleanup. Item searches see the same UUID, attributes and evidence at the source before commit and at the destination afterwards. If applying the batch to the live index fails, the collection rebuilds it from committed rows before allowing another write or snapshot. If that rebuild also fails, reopening can replay the committed deltas from the last complete snapshot. A retry after commit only removes the original source entries, including after reopen. Edits made at the destination survive. A changed source file causes a conflict so the caller can inspect it before cleanup. A successful deletion removes declarations in its scope. Namespace and account boundaries also apply to these operations. VikingDB continues to derive its declarations from its own root records.

The regression suite covers an ordinary pre-Item snapshot, reopening and rebuilding the index with retained declarations, nested grouping and attribute filtering, and concurrent local reads and writes. The native prototype measured 9.1–9.2 ms P95 for exact grouping over 50,000 synthetic rows on an M4 Pro. That experiment measures direct engine calls. Service latency and concurrent throughput depend on the integrated workload.
