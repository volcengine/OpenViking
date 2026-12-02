import type { FindResultItem, OpenVikingClient, SearchContextEntry } from "./client.js";
import type { MemoryOpenVikingConfig } from "./config.js";
import type { EffectiveQueryConfig } from "./query-config.js";
import { toJsonLog } from "./memory-ranking.js";
import { quickRecallPrecheck, withTimeout } from "./process-manager.js";
import {
  resolveRecallSearchPlan,
  type RecallResourceType,
} from "./registries/recall-resource-types.js";
import {
  type RecallTraceEntry,
  type RecallTraceResult,
} from "./recall-trace.js";
import { sanitizeUserTextForCapture } from "./text-utils.js";
import { selectRecallContent } from "./shared/recall-core.mjs";
import { fitContextBlocks } from "./shared/context-budget.mjs";
import { estimateTextTokens } from "./token-estimator.js";

const RECALL_QUERY_MAX_CHARS = 4_000;
const AUTO_RECALL_DEDUP_TURNS = 5;
const LEGACY_CHARS_PER_TOKEN = 4;
export const AUTO_RECALL_SOURCE_MARKER = "Source: openviking-auto-recall";

type Logger = {
  info: (msg: string) => void;
  warn?: (msg: string) => void;
};

const WRITE_OR_EFFECT_RE =
  /\b(write|edit|modify|delete|remove|migrate|deploy|release|publish|configure|patch)\b|写|改|修改|删除|迁移|部署|发布|配置|打补丁/i;
const EXECUTION_RE =
  /\b(fix|debug|test|build|run|implement|refactor|integrate|repair|troubleshoot)\b|修复|调试|测试|构建|运行|实现|重构|对接|排查/i;
const FAILURE_RE =
  /\b(error|exception|traceback|failed|failure|retry|exit code|test failed)\b|报错|异常|失败|重试|挂了|不通过/i;
const ENGINEERING_OBJECT_RE =
  /(?:^|\s)(?:[\w.-]+\/[\w./-]+|[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|md|json|ya?ml|toml|sh|sql))\b|`[^`]+`|\b(?:repo|workspace|plugin|service|component|hook|api|tool|package|module)\b|仓库|工作区|插件|服务|组件|接口|工具|模块|文件/i;
const EXPERIENCE_INTENT_RE =
  /经验|踩坑|最佳实践|不要再|按之前|avoid|best practice|lesson|pitfall/i;
const QUESTION_ONLY_RE =
  /^(?:什么是|是什么|区别|解释|讲讲|怎么看|为什么|如何理解|where is|what is|explain|difference between)\b|[?？]$/i;
const CASUAL_RE = /闲聊|翻译|总结当前对话|天气|笑话|hello|hi\b|你好/i;

export type ExperienceRecallTrigger =
  | "task_start"
  | "skill_load"
  | "subagent_start"
  | "write_preflight"
  | "cron_start";

export type ExperienceRecallDecision = {
  recall: boolean;
  trigger?: ExperienceRecallTrigger;
  score: number;
  reason: string;
};

export type PreparedRecallQuery = {
  query: string;
  truncated: boolean;
  originalChars: number;
  finalChars: number;
};

export function prepareRecallQuery(rawText: string): PreparedRecallQuery {
  const sanitized = sanitizeUserTextForCapture(rawText).trim();
  const originalChars = sanitized.length;
  const truncated = originalChars > RECALL_QUERY_MAX_CHARS;

  let query = sanitized;
  if (truncated) {
    // Pasted context often comes first and the actual question comes last.
    const separator = " … ";
    const availableChars = RECALL_QUERY_MAX_CHARS - separator.length;
    const headChars = Math.floor(availableChars / 2);
    const tailChars = availableChars - headChars;
    const head = sanitized.slice(0, headChars).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
    const tail = sanitized.slice(-tailChars).replace(/^[\uDC00-\uDFFF]/u, "").trimStart();
    query = head + separator + tail;
  }

  return {
    query,
    truncated,
    originalChars,
    finalChars: query.length,
  };
}

/** Estimate token count using the shared CJK-aware fallback for diagnostics. */
export function estimateTokenCount(text: string): number {
  return estimateTextTokens(text);
}

export type BuildMemoryLinesOptions = {
  recallPreferAbstract: boolean;
  includeUri?: boolean;
};

function memoryCategory(item: FindResultItem): string {
  return item.category?.trim() || "memory";
}

function indentContent(content: string): string {
  return content
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

function formatMemoryLine(
  item: FindResultItem,
  content: string,
  options: BuildMemoryLinesOptions,
): string {
  const category = memoryCategory(item);
  if (!options.includeUri) {
    return `- [${category}] ${content}`;
  }

  return [
    `- [${category}]`,
    `  <uri>${item.uri}</uri>`,
    indentContent(content),
  ].join("\n");
}

async function resolveMemoryContent(
  item: FindResultItem,
  readFn: (uri: string) => Promise<string>,
  options: BuildMemoryLinesOptions,
): Promise<string> {
  let content: string;

  if (options.recallPreferAbstract && item.abstract?.trim()) {
    content = item.abstract.trim();
  } else if (item.level === 2) {
    try {
      const fullContent = await readFn(item.uri);
      content =
        fullContent && typeof fullContent === "string" && fullContent.trim()
          ? fullContent.trim()
          : (item.abstract?.trim() || item.uri);
    } catch {
      content = item.abstract?.trim() || item.uri;
    }
  } else {
    content = item.abstract?.trim() || item.uri;
  }

  return content;
}

export async function buildMemoryLines(
  memories: FindResultItem[],
  readFn: (uri: string) => Promise<string>,
  options: BuildMemoryLinesOptions,
): Promise<string[]> {
  const lines: string[] = [];
  for (const item of memories) {
    const content = await resolveMemoryContent(item, readFn, options);
    lines.push(formatMemoryLine(item, content, options));
  }
  return lines;
}

export type BuildMemoryLinesWithBudgetOptions = BuildMemoryLinesOptions & {
  recallMaxInjectedChars?: number;
  recallTokenBudget?: number;
};

/**
 * Build memory lines with a character budget constraint.
 *
 * Individual memories are never truncated. A memory that cannot fit within the
 * remaining character budget is skipped so only complete memory entries are
 * injected.
 */
export async function buildMemoryLinesWithBudget(
  memories: FindResultItem[],
  readFn: (uri: string) => Promise<string>,
  options: BuildMemoryLinesWithBudgetOptions,
): Promise<{ lines: string[]; estimatedTokens: number }> {
  const charBudget = options.recallMaxInjectedChars ?? options.recallTokenBudget ?? 0;
  const lines: string[] = [];
  let totalTokens = 0;
  let totalChars = 0;

  for (const item of memories) {
    if (totalChars >= charBudget) {
      break;
    }

    const content = await resolveMemoryContent(item, readFn, options);
    const line = formatMemoryLine(item, content, options);
    const separatorChars = lines.length > 0 ? 1 : 0;
    const projectedChars = totalChars + separatorChars + line.length;

    if (projectedChars > charBudget) {
      continue;
    }

    const lineTokens = estimateTokenCount(line);

    lines.push(line);
    totalTokens += lineTokens;
    totalChars = projectedChars;
  }

  return { lines, estimatedTokens: totalTokens };
}

export function buildRecallContextBlock(memoryLines: string[]): string {
  return [
    "<relevant-memories>",
    AUTO_RECALL_SOURCE_MARKER,
    "The following OpenViking memories may be relevant:",
    ...memoryLines,
    "</relevant-memories>",
  ].join("\n");
}

function newTraceId(): string {
  return `recall_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function preview(value: string | undefined, maxChars: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function traceResourceType(entry: SearchContextEntry): RecallResourceType {
  if (entry.category === "resources" || entry.uri.startsWith("viking://resources")) {
    return "resource";
  }
  if (entry.origin === "actor_peer") {
    return "agent";
  }
  return "user";
}

function toTraceResult(entry: SearchContextEntry): RecallTraceResult {
  const resourceType = traceResourceType(entry);
  return {
    uri: entry.uri,
    resourceType,
    category: entry.category,
    score: entry.score,
    abstractPreview: preview(entry.text, 240),
    resultType: resourceType === "resource" ? "resource" : "memory",
  };
}

function boundTraceQuery(query: string, maxChars: number): { query: string; queryTruncated?: boolean } {
  if (query.length <= maxChars) {
    return { query };
  }
  return { query: query.slice(0, maxChars), queryTruncated: true };
}

function runtimeFlag(runtimeContext: unknown, key: string): unknown {
  return runtimeContext && typeof runtimeContext === "object"
    ? (runtimeContext as Record<string, unknown>)[key]
    : undefined;
}

export function isCronSession(sessionKey?: string, runtimeContext?: unknown): boolean {
  return Boolean(
    sessionKey?.includes(":cron:") ||
      runtimeFlag(runtimeContext, "isCron") === true ||
      runtimeFlag(runtimeContext, "automationKind") === "cron",
  );
}

export function shouldRecallAgentExperience(input: {
  latestUserText: string;
  sessionKey?: string;
  runtimeContext?: unknown;
  triggerHint?: ExperienceRecallTrigger;
  minQueryChars?: number;
  isBypassed?: boolean;
}): ExperienceRecallDecision {
  const text = sanitizeUserTextForCapture(input.latestUserText).trim();
  const minQueryChars = input.minQueryChars ?? 12;

  if (input.isBypassed) {
    return { recall: false, score: 0, reason: "session_bypassed" };
  }
  if (!text || text.length < minQueryChars) {
    return { recall: false, score: 0, reason: "query_too_short" };
  }
  if (/<openviking-context\b/i.test(input.latestUserText)) {
    return { recall: false, score: 0, reason: "already_injected" };
  }

  const trigger = input.triggerHint ?? (isCronSession(input.sessionKey, input.runtimeContext) ? "cron_start" : "task_start");
  if (trigger !== "task_start") {
    return { recall: true, trigger, score: 99, reason: "forced_trigger" };
  }

  let score = 0;
  if (WRITE_OR_EFFECT_RE.test(text)) score += 3;
  if (EXECUTION_RE.test(text)) score += 2;
  if (FAILURE_RE.test(text)) score += 2;
  if (ENGINEERING_OBJECT_RE.test(text)) score += 2;
  if (EXPERIENCE_INTENT_RE.test(text)) score += 1;

  if (CASUAL_RE.test(text)) score -= 3;
  if (QUESTION_ONLY_RE.test(text) && !ENGINEERING_OBJECT_RE.test(text) && !EXECUTION_RE.test(text)) {
    score -= 2;
  }

  if (score >= 3) {
    return { recall: true, trigger: "task_start", score, reason: "task_execution" };
  }
  return { recall: false, score, reason: score < 0 ? "non_execution" : "below_threshold" };
}

export async function buildAutoRecallContext(params: {
  cfg: Required<MemoryOpenVikingConfig>;
  queryConfig?: EffectiveQueryConfig;
  client: OpenVikingClient;
  agentId: string;
  actorPeerId?: string;
  queryText: string;
  logger: Logger;
  verbose?: (message: string) => void;
  traceRecorder?: { record(entry: RecallTraceEntry): void; recordAndFlush?: (entry: RecallTraceEntry) => Promise<unknown> };
  sessionId?: string;
  sessionKey?: string;
  ovSessionId?: string;
  rawUserTextPreview?: string;
  queryTruncated?: boolean;
  resourceTypes?: RecallResourceType[];
  dedupTurns?: number;
  availableTokens?: number;
}): Promise<{ block?: string; memoryCount: number; estimatedTokens: number }> {
  const { cfg, client, agentId, actorPeerId, queryText, logger, verbose } = params;
  const queryConfig = params.queryConfig;

  if (!cfg.autoRecall || queryText.length < 5 || (params.availableTokens !== undefined && params.availableTokens < 64)) {
    return { memoryCount: 0, estimatedTokens: 0 };
  }

  const precheck = await quickRecallPrecheck(client, actorPeerId);
  if (!precheck.ok) {
    verbose?.(`openviking: skipping auto-recall because precheck failed (${precheck.reason})`);
    return { memoryCount: 0, estimatedTokens: 0 };
  }

  return withTimeout(
    (async () => {
      const scoreThreshold = queryConfig?.scoreThreshold ?? cfg.recallScoreThreshold;
      const recallLimit = queryConfig?.recallLimit ?? cfg.recallLimit;
      const maxInjectedChars = queryConfig?.maxInjectedChars ?? cfg.recallMaxInjectedChars;
      const recallPreferAbstract = queryConfig?.recallPreferAbstract ?? cfg.recallPreferAbstract;
      const searchPlan = resolveRecallSearchPlan(params.resourceTypes ?? queryConfig?.resourceTypes ?? cfg.recallTargetTypes, {
        ovSessionId: params.ovSessionId,
        agentId,
      });
      const contextTypes = [...new Set(searchPlan.searches.map((search) => search.contextType))];
      const maxTokens = Math.min(
        32_000,
        params.availableTokens === undefined ? Infinity : Math.max(0, Math.floor(params.availableTokens) - 32),
        Math.max(64, Math.round(maxInjectedChars / LEGACY_CHARS_PER_TOKEN)),
      );
      if (maxTokens < 64) return { memoryCount: 0, estimatedTokens: 0 };
      const startedAt = Date.now();
      let contextResult: Awaited<ReturnType<OpenVikingClient["searchContext"]>> | undefined;
      let requestError: unknown;

      try {
        contextResult = await client.searchContext(queryText, {
          sessionId: params.ovSessionId,
          limit: recallLimit,
          recallCompress: cfg.recallCompress,
          scoreThreshold,
          contextType: contextTypes.length === 1 ? contextTypes[0] : contextTypes,
          queryExpansion: "auto",
          maxTokens,
          detail: recallPreferAbstract ? "abstract" : undefined,
          dedupTurns: params.dedupTurns ?? (params.ovSessionId ? AUTO_RECALL_DEDUP_TURNS : undefined),
          peerScope: "actor",
          actorPeerId,
          requestTimeoutMs: cfg.autoRecallTimeoutMs,
        });
      } catch (error) {
        requestError = error;
      }

      const durationMs = Date.now() - startedAt;
      const entries = (contextResult?.entries ?? []).filter((entry) => Boolean(entry.uri));
      const rawRetrievalErrors = contextResult?.stats?.retrieval_errors;
      const retrievalErrors = Array.isArray(rawRetrievalErrors)
        ? rawRetrievalErrors.map((error) => String(error))
        : [];
      const searchError = requestError
        ? String(requestError)
        : retrievalErrors.length > 0
          ? retrievalErrors.join("; ")
          : undefined;

      if (searchError) {
        logger.warn?.(`openviking: auto-recall context search failed: ${searchError}`);
      }

      const traceSearches: RecallTraceEntry["searches"] = [
        ...searchPlan.skipped.map((skipped) => ({
          resourceType: skipped.resourceType,
          limit: recallLimit,
          scoreThreshold,
          durationMs: 0,
          total: 0,
          results: [],
          error: skipped.reason,
        })),
        ...searchPlan.searches.map((search) => {
          const matchingEntries = entries.filter((entry) =>
            search.contextType === "resource"
              ? traceResourceType(entry) === "resource"
              : traceResourceType(entry) !== "resource"
          );
          return {
            resourceType: search.resourceType,
            contextType: search.contextType,
            limit: recallLimit,
            scoreThreshold,
            durationMs,
            total: matchingEntries.length,
            results: matchingEntries
              .map(toTraceResult)
              .slice(0, cfg.traceRecallMaxResultsPerSearch),
            error: searchError,
          };
        }),
      ];

      const candidateCount = typeof contextResult?.stats?.candidates === "number"
        ? contextResult.stats.candidates
        : entries.length;
      const recordTrace = async (
        injectedEntries: SearchContextEntry[],
        injectedCount: number,
        estimatedTokens?: number,
      ) => {
        const entry: RecallTraceEntry = {
          schemaVersion: "1.0",
          traceId: newTraceId(),
          ts: Date.now(),
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          ovSessionId: params.ovSessionId,
          agentId,
          source: "auto_recall",
          operationType: "semantic_find",
          resourceTypes: searchPlan.resourceTypes,
          trigger: {
            rawUserTextPreview: params.rawUserTextPreview,
            ...boundTraceQuery(queryText, cfg.traceRecallQueryMaxChars),
            derivedKeywords: [],
            queryTruncated: params.queryTruncated || queryText.length > cfg.traceRecallQueryMaxChars,
          },
          searches: traceSearches,
          selected: injectedEntries.map((contextEntry) => ({
            uri: contextEntry.uri,
            resourceType: traceResourceType(contextEntry),
            category: contextEntry.category,
            score: contextEntry.score,
            abstractPreview: preview(contextEntry.text, cfg.traceRecallPreviewChars),
            injected: true,
          })),
          stats: {
            candidateCount,
            selectedCount: injectedEntries.length,
            injectedCount,
            estimatedTokens,
          },
        };
        // Trace persistence is diagnostic best-effort; never put JSONL flush latency on the auto-recall critical path.
        params.traceRecorder?.record(entry);
      };

      const digest = contextResult?.digest?.trim() ?? "";
      const rendered = selectRecallContent(contextResult);
      if (requestError || !rendered) {
        await recordTrace([], 0, 0);
        return { memoryCount: 0, estimatedTokens: 0 };
      }

      const usedTokens = contextResult?.stats?.used_tokens;
      const estimatedTokens = !digest && typeof usedTokens === "number" && Number.isFinite(usedTokens)
        ? Math.max(0, Math.ceil(usedTokens))
        : estimateTokenCount(rendered);
      const block = buildRecallContextBlock([rendered]);
      if (!fitContextBlocks([block], params.availableTokens)[0]) {
        await recordTrace([], 0, 0);
        return { memoryCount: 0, estimatedTokens: 0 };
      }
      verbose?.(
        `openviking: injecting ${entries.length} memories (${block.length} chars, ~${estimatedTokens} tokens, serverMaxTokens=${maxTokens})`,
      );
      verbose?.(
        `openviking: inject-detail ${toJsonLog({
          count: entries.length,
          entries: entries.map((contextEntry) => ({
            uri: contextEntry.uri,
            category: contextEntry.category,
            score: contextEntry.score,
            detail: contextEntry.detail,
          })),
        })}`,
      );

      await recordTrace(entries, entries.length, estimatedTokens);
      return { block, memoryCount: entries.length, estimatedTokens };
    })(),
    cfg.autoRecallTimeoutMs,
    "openviking: auto-recall search timeout",
  );
}
