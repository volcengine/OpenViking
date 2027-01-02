// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/** Arbitrary JSON object returned by APIs without a dedicated result type. */
export type JsonObject = Record<string, unknown>;
/** One target URI or multiple target scopes. */
export type TargetURI = string | string[];
/** Header values accepted without requiring the DOM-only `HeadersInit` alias. */
export type ClientHeaders =
  Headers | Record<string, string> | [string, string][];
/** Temporary upload storage mode supported by the OpenViking server. */
export type UploadMode = "local" | "shared";
/** Resource post-ingest processing modes accepted by addResource. */
export type ProcessingMode = "semantic_and_vectors" | "vectors_only";
/** Observer response format supported by HTTP observer APIs. */
export type ObserverFormat = "table" | "json";
/** Conflict policy accepted when importing an OVPack. */
export type PackConflictPolicy = "fail" | "overwrite" | "skip";
/** Vector handling strategy accepted when importing an OVPack. */
export type PackVectorMode = "auto" | "recompute" | "require";

/** Connection, identity and transport configuration. */
export interface ClientConfig {
  baseUrl: string;
  apiKey?: string;
  account?: string;
  user?: string;
  actorPeerId?: string;
  timeout?: number;
  headers?: ClientHeaders;
  fetch?: typeof globalThis.fetch;
  profile?: boolean;
  uploadMode?: UploadMode;
}

/** Options applied to a request-scoped client view. */
export interface ClientOptions {
  /**
   * Correlation identifier sent as X-Request-ID. Empty or whitespace-only
   * values leave the base client's headers unchanged.
   */
  requestId?: string;
}

/** A Node.js local path or remote URL accepted by resource APIs. */
export type UploadSource = string;

/** Options shared by OVPack export and backup operations. */
export interface ExportPackOptions extends RequestOptions {
  maxPartSize?: number;
}

/** Options shared by OVPack import and restore operations. */
export interface ImportPackOptions {
  onConflict?: PackConflictPolicy;
  vectorMode?: PackVectorMode;
}

/** Options for creating a filesystem snapshot. */
export interface GitCommitOptions {
  message: string;
  paths?: string[];
  branch?: string;
  authorName?: string;
  authorEmail?: string;
}
/** Options for restoring a filesystem snapshot. */
export interface GitRestoreOptions {
  sourceCommit: string;
  projectDir?: string;
  branch?: string;
  dryRun?: boolean;
  message?: string;
  authorName?: string;
  authorEmail?: string;
}
/** Raw file returned by a snapshot lookup. */
export interface GitBlob {
  oid: string;
  size: number;
  bytes: Uint8Array;
}

/** Per-request cancellation options. */
export interface RequestOptions {
  signal?: AbortSignal;
}
/** Options shared by asynchronous processing APIs. */
export interface WaitOptions {
  wait?: boolean;
  /** @deprecated Accepted for compatibility and ignored. */
  timeout?: number;
  telemetry?: unknown;
}
/** Options for mounting an MCP tool as a live context node. */
export interface MountMCPToolOptions {
  description?: string;
  timeoutSeconds?: number;
  arguments?: JsonObject;
  tags?: string[];
  wait?: boolean;
}
/** One MCP-backed live context node in a batch mount request. */
export interface MCPToolMount {
  toolUri: string;
  nodeUri: string;
  title: string;
  description?: string;
  timeoutSeconds?: number;
  arguments?: JsonObject;
  tags?: string[];
}
/** A batch skips failed items, retaining completed changes and processing later nodes. */
export interface MCPBatchResult {
  total: number;
  succeeded: string[];
  failed: {
    node_uri: string;
    code: string;
    message: string;
    applied: boolean;
  }[];
  not_attempted: string[];
}
export interface MCPBatchMountResult extends MCPBatchResult {
  mounts: JsonObject[];
}
export interface MCPBatchUnmountResult extends MCPBatchResult {
  unmounts: JsonObject[];
}
/** One live context mount affected by an MCP catalog sync. */
export interface MCPAffectedMount {
  node_uri: string;
  tool_uri: string;
  tool: string;
  status: "REVIEW" | "INVALID" | "REMOVED";
  mounted_input_revision: string;
  current_input_revision: string | null;
  reason: string;
}
/** MCP tool-name changes reported by a catalog sync. */
export interface MCPToolChanges {
  added: string[];
  changed: string[];
  unchanged: string[];
  removed: string[];
}
/** Result returned by syncMCP. */
export interface MCPSyncResult {
  name: string;
  synced: boolean;
  protocol_version: string;
  tool_count: number;
  changes: MCPToolChanges;
  affected_mounts: MCPAffectedMount[];
}
/** Writable direct grants and inheritance mode. */
export interface AclSpec {
  acl_mode?: "inherit" | "restricted";
  entries?: { principal: string; level: "read" | "write" | "manage" }[];
}
/** Resource import options. */
export interface AddResourceOptions extends WaitOptions {
  acl?: AclSpec;
  to?: string;
  parent?: string;
  createParent?: boolean;
  reason?: string;
  instruction?: string;
  strict?: boolean;
  ignoreDirs?: string;
  include?: string;
  exclude?: string;
  directlyUploadMedia?: boolean;
  preserveStructure?: boolean;
  watchInterval?: number;
  processingMode?: ProcessingMode;
  args?: JsonObject;
  tags?: string[];
  tagMode?: "replace" | "append" | "clear";
  extra?: JsonObject;
}
/** Content write options. */
export interface WriteOptions extends WaitOptions {
  expectedTimestampVersion?: number | null;
  useSnapshot?: boolean;
  acl?: AclSpec;
  mode?: string;
  processingMode?: ProcessingMode;
  tags?: string[];
  tagMode?: "replace" | "append" | "clear";
  resolveConflicts?: boolean;
  deferProcessing?: boolean;
  extra?: JsonObject;
}
/** One file write in a batch. */
export interface BatchWriteOperation {
  uri: string;
  content?: string;
  contentBase64?: string;
  mode?: "replace" | "append" | "create" | "upsert";
  expectedSha256?: string;
  expectedTimestampVersion?: number | null;
  ifAbsent?: boolean;
  resolveConflicts?: boolean;
  tags?: string[];
  tagMode?: "replace" | "append" | "clear";
  acl?: AclSpec;
}
/** Batch-write request options. */
export interface BatchWriteOptions extends WaitOptions {
  useSnapshot?: boolean;
  deferProcessing?: boolean;
  processingMode?: ProcessingMode;
  skipConflicts?: boolean;
  extra?: JsonObject;
}
/** Full compilation inputs; creation accepts scheduling controls in args. */
export interface CompileInput {
  from: string[];
  to: string;
  skill: string;
  instruction?: string;
  args?: JsonObject;
}
/** Select saved inputs or supply full inputs; in-place memory mode needs no sources. */
export type CompileRequest =
  | (CompileInput & { compile_name?: never })
  | (Omit<CompileInput, "from" | "skill"> & {
      skill: "memory";
      from?: [];
      compile_name?: never;
    })
  | {
      compile_name: string;
      from?: never;
      to?: never;
      skill?: never;
      instruction?: never;
      /** Optional arguments for this run. */
      args?: JsonObject & { owner_user_id?: string; "session-id"?: string };
    };
/** Retrieval tag update options. */
export interface SetTagsOptions {
  mode?: "replace" | "append" | "clear";
  recursive?: boolean;
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Reindex request options. */
export interface ReindexOptions {
  mode?: string;
  wait?: boolean;
  force?: boolean;
  recursive?: boolean;
  tags?: string[];
  tagMode?: "replace" | "append" | "clear";
  extra?: JsonObject;
}
/** Semantic retrieval options shared by find and search. */
export interface FindOptions {
  /** Return matching Item roots on Item-enabled VikingDB collections. */
  searchAsItem?: boolean;
  /** Item aggregation ("max" or "sum") or keyword search parameters. */
  args?: JsonObject;
  targetUri?: TargetURI;
  image?: string;
  limit?: number;
  nodeLimit?: number;
  scoreThreshold?: number;
  filter?: JsonObject;
  contextType?: unknown;
  telemetry?: unknown;
  since?: string;
  until?: string;
  timeField?: string;
  level?: number[];
  tags?: string[];
  extraFields?: Array<"tags" | "metadata">;
  includeProvenance?: boolean;
  readContent?: boolean;
  eventsTimeDecayProtection?: string | null;
  extra?: JsonObject;
}
/** Session-aware retrieval options. */
export interface SearchOptions extends FindOptions {
  sessionId?: string;
  searchType?: "semantic" | "keywords";
}
/** Server-side context assembly options. */
export interface SearchContextOptions {
  searchType?: "semantic" | "keywords";
  image?: string;
  sessionId?: string;
  limit?: number;
  nodeLimit?: number;
  scoreThreshold?: number;
  filter?: JsonObject;
  contextType?: unknown;
  includeProvenance?: boolean;
  tags?: string[];
  since?: string;
  until?: string;
  timeField?: string;
  eventsTimeDecayProtection?: string | null;
  queryExpansion?: "off" | "auto";
  maxTokens?: number;
  quotas?: Record<string, number>;
  purpose?: "chat" | "coding";
  detail?: string | Record<string, string>;
  dedupTurns?: number;
  excludeUris?: string[];
  peerScope?: "actor" | "all";
  otherPeerPenalty?: number | Record<string, number>;
  rewrite?: boolean | "auto";
  rewriteMaxBullets?: number;
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Content grep options. */
export interface GrepOptions {
  caseInsensitive?: boolean;
  nodeLimit?: number;
  levelLimit?: number;
  excludeUri?: string;
  tags?: string[];
  extraFields?: Array<"tags" | "metadata">;
  /** @deprecated Prefer extraFields: ["tags"]. */
  includeTags?: boolean;
}
/** File glob options. */
export interface GlobOptions {
  nodeLimit?: number;
  extraFields?: string[];
  tags?: string[];
  /** @deprecated Prefer extraFields: ["tags"]. */
  includeTags?: boolean;
}
/** Directory listing options. */
export interface ListOptions {
  simple?: boolean;
  recursive?: boolean;
  output?: string;
  absLimit?: number;
  /** @deprecated Prefer extraFields: ["abstract"]. */
  includeAbstract?: boolean;
  /** @deprecated Prefer extraFields: ["overview"]. */
  includeOverview?: boolean;
  overviewLimit?: number;
  showAllHidden?: boolean;
  nodeLimit?: number;
  offset?: number;
  limit?: number;
  sortBy?: "name" | "mtime";
  sortOrder?: "asc" | "desc";
  extraFields?: Array<
    "locked" | "id" | "count" | "abstract" | "overview" | "tags" | "metadata"
  >;
  tags?: string[];
  /** @deprecated Prefer extraFields: ["tags"]. */
  includeTags?: boolean;
}
/** Directory tree options. */
export interface TreeOptions {
  output?: string;
  absLimit?: number;
  /** @deprecated Prefer extraFields: ["abstract"]. */
  includeAbstract?: boolean;
  /** @deprecated Prefer extraFields: ["overview"]. */
  includeOverview?: boolean;
  overviewLimit?: number;
  showAllHidden?: boolean;
  directoriesOnly?: boolean;
  nodeLimit?: number;
  levelLimit?: number;
  offset?: number;
  limit?: number;
  extraFields?: Array<
    "locked" | "id" | "count" | "abstract" | "overview" | "tags" | "metadata"
  >;
  tags?: string[];
  /** @deprecated Prefer extraFields: ["tags"]. */
  includeTags?: boolean;
}
/** Directory listing page with pagination metadata. */
export interface ListPage {
  result: unknown[];
  hasMore: boolean;
}
/** Directory tree page with pagination metadata. */
export interface TreePage {
  result: JsonObject[];
  hasMore: boolean;
}
/** Session message payload. */
export interface Message {
  role: string;
  content?: string;
  parts?: JsonObject[];
  createdAt?: string;
  peerId?: string;
  turnId?: string;
  messageKind?:
    "user_query" | "assistant_step" | "tool_transport" | "checkpoint";
  sourceMessageIds?: string[];
  telemetry?: unknown;
}
/** Session creation options. */
export interface CreateSessionOptions {
  sessionId?: string;
  memoryPolicy?: JsonObject;
  autoCommitPolicy?: JsonObject | null;
  memoryExtractionConfig?: MemoryExtractionConfig;
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Event-memory extraction settings shared by session create and update. */
export interface MemoryExtractionConfig {
  events?: {
    tags?: string[];
  };
}
/** Mutable session configuration. */
export interface UpdateSessionConfigOptions {
  memoryExtractionConfig?: MemoryExtractionConfig;
  autoCommitPolicy?: JsonObject | null;
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Batch message request options. */
export interface BatchAddMessagesOptions {
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Session commit and turn-retention options. */
export interface CommitSessionOptions {
  /** Override only Working Memory for this commit; null inherits the session policy. */
  enableWorkingMemory?: boolean | null;
  keepRecentCount?: number;
  retentionMode?: "turn_budget";
  keepRecentTurnCount?: number;
  retainedMessageTokenBudget?: number;
  minRawTailSteps?: number;
  eventTags?: string[];
  telemetry?: unknown;
  extra?: JsonObject;
}
/** Pagination options for Experience trajectories. */
export interface ExperienceTrajectoryOptions {
  limit?: number;
  offset?: number;
  startDate?: string;
  endDate?: string;
}
/** Date filters for Experience outcome aggregation. */
export interface ExperienceOutcomeOptions {
  startDate?: string;
  endDate?: string;
}
/** Manifest resolver options. */
export interface ResolveAssetsOptions {
  catalogYaml?: string;
  manifestLabel?: string;
  catalogLabel?: string;
  extra?: JsonObject;
}
/** One-shot Git credentials for asset preflight. */
export interface AssetGitAuth {
  username?: string;
  token?: string;
}
/** Git asset preflight options. */
export interface PreflightAssetOptions {
  branch?: string;
  commit?: string;
  authConfig?: AssetGitAuth;
  extra?: JsonObject;
}
/** Background task filters. */
export interface TaskListOptions {
  taskType?: string;
  status?: string;
  resourceId?: string;
  limit?: number;
}
/** Options for retrieving an installed skill. */
export interface GetSkillOptions {
  includeContent?: boolean;
  includeFiles?: boolean;
  includeSource?: boolean;
  level?: number;
  targetUri?: string;
}
/** Fields that can be changed on a watch task. */
export interface UpdateWatchOptions {
  watchInterval?: number;
  isActive?: boolean;
  reason?: string;
  instruction?: string;
}
/** One retrieval hit. Only fields the retrieval pipeline populates are typed;
 * `search_tags` is surfaced under `tags` to match the tags filter parameter. */
export interface MatchedContext {
  uri?: string;
  context_type?: string;
  level?: number;
  abstract?: string;
  score?: number;
  origin_score?: number | null;
  time_score?: number | null;
  tags?: string[];
  item_uuid?: string;
  item_attrs?: Record<string, string>;
  item_extra_info?: JsonObject;
  size?: number | null;
  metadata?: JsonObject;
  [key: string]: unknown;
}
/** Grouped semantic retrieval results. */
export interface FindResult {
  memories?: MatchedContext[];
  resources?: MatchedContext[];
  skills?: MatchedContext[];
  [key: string]: unknown;
}
/** One assembled context entry. */
export interface SearchContextEntry {
  uri?: string;
  category?: string;
  score?: number;
  detail?: string;
  text?: string;
  origin?: string;
}
/** Injection-ready server-side context. */
export interface SearchContextResult {
  entries?: SearchContextEntry[];
  rendered?: string;
  digest?: string;
  stats?: JsonObject;
}
/** Error payload returned by OpenViking. */
export interface APIErrorInfo {
  code?: string;
  message?: string;
  details?: JsonObject;
}
/** Standard OpenViking HTTP response envelope. */
export interface ResponseEnvelope<T> {
  status?: string;
  result?: T;
  meta?: { timestamp_version: number | null } | null;
  has_more?: boolean;
  error?: APIErrorInfo;
  telemetry?: unknown;
  profile?: string[];
  detail?: unknown;
}

/** Options for reading stored metadata with file content. */
export interface ReadOptions {
  withMeta?: boolean;
}

/** Stored metadata, including its timestamp version or null when unavailable. */
export interface ReadMeta {
  timestampVersion: number | null;
}

/** Text content and its stored metadata. */
export interface ReadResult {
  content: string;
  meta: ReadMeta;
}
