import type { OvHttpRequestOptions } from "./ov-http.mjs";

export type ContextSearchBody = {
  query: string;
  mode: "context";
  purpose: "coding";
  score_threshold: number;
  quotas?: Record<string, number>;
  max_tokens?: number;
  peer_scope?: "actor";
  session_id?: string;
  query_expansion?: "off" | "auto";
  dedup_turns?: number;
  exclude_uris?: string[];
  extra_scopes?: Array<{ type?: string; target_uri: string; limit?: number; min_score?: number }>;
  rewrite?: boolean | "auto";
  rewrite_max_bullets?: number;
};

export type NormalizedContextEntry = {
  uri: string;
  category: string;
  detail: string;
  score: number;
  scope_type?: string;
  tags: string[];
  text: string;
};

export function buildContextSearchBody(
  cfg?: Record<string, unknown>,
  options?: {
    sessionId?: string;
    excludeUris?: string[];
    localCompressorAvailable?: boolean;
  },
): ContextSearchBody;

export function contextRequestTimeoutMs(
  cfg?: Record<string, unknown>,
  body?: Record<string, unknown>,
): number | undefined;

export function normalizeContextEntry(entry?: unknown): NormalizedContextEntry;

export type RecallFetchJSON = (
  path: string,
  init?: RequestInit,
  options?: OvHttpRequestOptions,
) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>;

export type RecallOptions = {
  actorPeerId?: string;
  strictPeerScope?: boolean;
  legacyPeerId?: string;
  sessionId?: string;
  log?: (stage: string, data?: any) => void;
  localCompressorAvailable?: boolean;
  runCompressor?: ((prompt: string) => Promise<string | null>) | null;
  digestCachePath?: string;
};

export type DetailedRecall = {
  block: string;
  contentCount: number;
  hintCount: number;
  budgetUsed: number;
  stage: "server_assembled" | "ranked" | "no_results" | "filtered_out" | "request_rejected";
  error?: string;
};

export function buildRecallBlockDetailed(
  fetchJSON: RecallFetchJSON,
  cfg: Record<string, any>,
  query: string,
  options?: RecallOptions,
): Promise<DetailedRecall>;

export function buildRecallBlock(
  fetchJSON: RecallFetchJSON,
  cfg: Record<string, any>,
  query: string,
  options?: RecallOptions,
): Promise<string | null>;

export function buildRecallEndpointBody(cfg?: Record<string, any>): Record<string, any>;
export function estimateTokens(text: string): number;
export function isRecallEnabled(cfg?: Record<string, any>): boolean;

export function selectRecallContent(result?: { rendered?: string; digest?: string; stats?: Record<string, unknown> }): string;
export const RECALL_CONTEXT_TEMPLATE: string;
export const TAGGED_ENTRIES_NOTE_PREFIX: string;
export function taggedContextEntries(result?: unknown): Array<{ uri: string; tags: string[] }>;
