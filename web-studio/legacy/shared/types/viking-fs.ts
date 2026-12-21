export type VikingFileType =
  | 'directory'
  | 'image'
  | 'markdown'
  | 'jsonl'
  | 'code'
  | 'text'
  | 'binary'

export interface VikingFsEntry {
  uri: string
  name: string
  isDir: boolean
  size: string
  sizeBytes: number | null
  modTime: string
  modTimestamp: number | null
  abstract: string
  overview?: string
}

export interface VikingListQueryOptions {
  output?: 'agent' | 'original'
  detail?: 'none' | 'full'
  showAllHidden?: boolean
  nodeLimit?: number
  limit?: number | null
  absLimit?: number
  recursive?: boolean
  simple?: boolean
  sortBy?: 'name' | 'mtime'
  sortOrder?: 'asc' | 'desc'
}

export interface VikingTreeQueryOptions {
  output?: 'agent' | 'original'
  detail?: 'none' | 'full'
  showAllHidden?: boolean
  nodeLimit?: number
  limit?: number | null
  absLimit?: number
  levelLimit?: number
}

export interface VikingReadQueryOptions {
  offset?: number
  limit?: number
  raw?: boolean
}

export interface VikingListResult {
  uri: string
  entries: Array<VikingFsEntry>
}

export interface VikingTreeResult {
  rootUri: string
  nodes: Array<VikingFsEntry>
}

export interface VikingReadResult {
  uri: string
  content: string
  offset: number
  limit: number
  truncated: boolean
}

export interface VikingPreviewPolicy {
  maxAutoReadBytes?: number
  defaultReadLimit?: number
  requireKnownSize?: boolean
}

export interface VikingPreviewResult {
  entry: VikingFsEntry
  fileType: VikingFileType
  shouldAutoRead: boolean
  reason?: 'binary' | 'too-large' | 'unknown-size'
  content: string
  offset: number
  limit: number
  truncated: boolean
}

export interface VikingApiError {
  code: string
  message: string
  statusCode?: number
  details?: unknown
}

// --- Find / Search types ---

export type {
  FindContextType,
  FindQueryPlan,
  FindQueryPlanItem,
  FindResultItem,
  GroupedFindResult,
} from '#legacy/shared/api/retrieval'
