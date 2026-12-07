# Local Item Search

OpenViking can return one directory Item for evidence retrieved from its members. Local storage already indexes member URIs. The earlier local implementation opened a separate declaration store and read every scored member from the primary store to recover its URI.

## Declaration and index ownership

The native Catalog stores an explicit declaration under a reserved versioned prefix in the collection's existing KV store. The key identifies the account and canonical root URI. The value holds its UUID and its own attributes. A repeated declaration returns the original UUID. Attributes belong to that root, and members may contribute to every declared ancestor according to union inheritance.

The shortened URI returned by `fs/ls` can be used to repeat a declaration, write a member, or scope an Item query. Existing declarations keep their stored URI and UUID. A content rewrite retires older vector records for the same file under shortened aliases.

The existing vector store, field schema, and index snapshot format carry the same candidate data. The Item query builds a reverse projection from the current URI postings on first use. Native vector mutations update the projection together with the scalar index under its writer lock. Publishing a replacement index discards the old projection, and the next Item query derives the new one. Reopening a collection or replacing its index preserves the Catalog prefix. Dropping the collection removes the prefix together with its store. Keys from preview builds that used a separate Catalog database are outside this format.

Native snapshots written by preview builds that split path values at semicolons can contain truncated URI postings. Opening one preserves the old postings. Updating an affected record or rebuilding the scalar index from the stored candidate rows restores the full URI. The repair survives the next snapshot.

OVPack restores files and, when present, portable vector records. Explicit Item declarations stay in the source collection's Catalog, including root UUIDs and attributes. Importing an OVPack into an empty collection starts with an empty Item Catalog, with or without a vector snapshot.

OVPack follows the same destination lifecycle for Item declarations as for directly assigned ACLs. A resource import with `on_conflict="overwrite"` replaces the destination subtree and removes its existing declarations. Imported members can still contribute to declared ancestors above that subtree. Account restore merges into existing directories and preserves their declarations. If it replaces a directory with a file, it removes the replaced directory's declaration.

## Retrieval

The native Flat scorer visits eligible rows in index order. The existing account, path, and ACL predicates constrain this visit. Member filters narrow the candidate bitmap first. Small candidate sets check the attributes of their declared ancestors directly. Wider searches can narrow the bitmap with root attributes before scoring. Each group must satisfy the complete filter for that member. Ancestor lookup uses the in-memory URI projection and a read view of the sparse Catalog. The scorer contributes each eligible member score to its groups directly. Only the returned groups and their bounded evidence are sorted and serialized. Filter-only queries use the same candidate and group predicates with zero scores.

This follows the explicit declaration and recall aggregation model used by the [Item Search protocol](../en/api/06-retrieval.md#item-search-preview). The native local path also serves Item requests when optional cuVS is configured, since the local index maintains its CPU representation. The existing keyword capability boundary applies.

## Lifecycle and validation

A local file or directory move affects Item search when it moves a declaration, or when its source or destination intersects a declared Item. The existing source and destination path leases cover file preparation, commit, and cleanup. While both leases are held, the filesystem stages the destination payload and backs up only files it will overwrite. The move record in the collection's existing store describes this preparation. When a local destination directory is absent, one filesystem rename publishes the prepared tree. A move into an existing directory installs the affected files individually and retains backups for rollback. The destination files are installed before the store batch changes the declarations, vectors, and replay deltas. Searches use the old or the committed index view. The destination file contents can be visible before the store batch, and searches continue during file preparation.

On a precommit failure, undo the published files using the retained backups. Startup resolves interrupted preparations before serving requests. After commit, the destination is already readable. A retry removes the original source entries and temporary files and preserves later destination writes. Source content digests and a check for new source index records protect later writes, including equal-size writes within the same second. A changed or reindexed source causes a conflict. The collection prepares the vector mutations before publication and checks the Store generation before reusing them. Search keeps the same index view through scoring and candidate reads while a move commits. If the Store fails to acknowledge a batch, the collection checks its replay record. The existing index rebuild repairs committed rows before writes or snapshots proceed. Local declarations and move records share the existing store, and staged files contain only file payloads and backups.

Directory deletion retires the vectors and declarations under the path lease before removing files. If file cleanup fails, retry deletion to remove the remaining files. A later ordinary directory created at the same URI starts without the deleted declarations. Namespace and account boundaries also apply to these operations. VikingDB continues to derive its declarations from its own root records.

Local deletion and moves use the existing URI index and Item Catalog to find the stored URIs that map to the same filesystem path. This includes paths that mix full and shortened components. When multiple vector rows represent the same file, a move prefers the row whose stored content digest matches the source file and uses the existing update timestamps to order competing versions. It reports a conflict before publishing files if those fields cannot distinguish different vectors.

For directory moves with shortened paths, the transfer manifest supplies one destination URI per physical entry. The move clears index rows for overwritten files by their physical destination and uses the same URI mapping to write vectors and relocate explicit Item declarations.

A retry can recover the logical source URI from the Store receipt after the source records have moved. If a new declaration fails to acknowledge, rollback retires the declaration in the Store before removing the directory. If the Store cannot confirm retirement, the directory stays in place for retry. Once an earlier move has committed, a new move to a different destination can retire the earlier receipt after verifying that the source has changed. Retiring the receipt leaves the earlier destination and the current source intact.

Early previews recorded source file sizes and modification times in committed move receipts. After upgrade, retrying one of these moves returns HTTP 409 while recorded source files remain. Verify the original destination, then move the remaining source to a new path to keep it. If the source can safely be discarded, remove it and retry the original move to clear the receipt.

The regression suite covers an ordinary pre-Item snapshot, reopening and rebuilding the index with retained declarations, nested grouping and attribute filtering, and concurrent local reads and writes. The native prototype measured 9.1–9.2 ms P95 for exact grouping over 50,000 synthetic rows on an M4 Pro. That experiment measures direct engine calls. Service latency and concurrent throughput depend on the integrated workload.
