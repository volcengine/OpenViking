import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic-write.mjs";
import { userOvDir } from "./home.mjs";

import { compressRecallContext } from "./recall-compress-core.mjs";

const PREFERENCE_QUERY_RE = /prefer|preference|favorite|favourite|like|偏好|喜欢|爱好|更倾向/i;
const TEMPORAL_QUERY_RE = /when|what time|date|day|month|year|yesterday|today|tomorrow|last|next|什么时候|何时|哪天|几月|几年|昨天|今天|明天/i;
const QUERY_TOKEN_RE = /[a-z0-9一-龥]{2,}/gi;
const STOPWORDS = new Set([
  "what", "when", "where", "which", "who", "whom", "whose", "why", "how", "did", "does",
  "is", "are", "was", "were", "the", "and", "for", "with", "from", "that", "this", "your", "you",
]);
const USER_RESERVED_DIRS = new Set(["memories", "skills"]);
const SOURCES = [
  { type: "memory", uri: "viking://~/memories", bucket: "memories" },
  { type: "skill", uri: "viking://~/skills", bucket: "skills" },
];
const DEFAULT_CONTEXT_LIMIT = 10;
const DEFAULT_CONTEXT_MAX_TOKENS = 1600;
const DEFAULT_REWRITE_MAX_BULLETS = 6;
const CODING_QUOTA_WEIGHTS = {
  events: 1,
  entities: 2,
  preferences: 1,
  experiences: 1,
  resources: 3,
  skills: 2,
};

let userSpaceCache = "";

/**
 * Is recall on for this config?
 *
 * The switch has four spellings in the wild: a boolean `autoRecall`, opencode's
 * `{ enabled }` object, dsh and pi's `syncTurns`, and the global `enabled`
 * that turns the whole plugin off. Reading it here rather than in each loader
 * is what keeps it from drifting a fifth time — and any spelling that says off
 * wins, so a config that disables recall under an older name still disables it.
 */
export function isRecallEnabled(cfg = {}) {
  return isSwitchOn([cfg.enabled, cfg.autoRecall, cfg.recall, cfg.syncRecall]);
}

/** Any recognised spelling that says off wins; everything else means on. */
function isSwitchOn(values) {
  for (const value of values) {
    if (value === false) return false;
    if (value && typeof value === "object" && !Array.isArray(value) && value.enabled === false) return false;
  }
  return true;
}

export function estimateTokens(text) {
  return text ? Math.ceil(String(text).length / 4) : 0;
}

function scaleQuotas(limit, weights) {
  const slots = Math.max(1, Math.floor(Number(limit) || DEFAULT_CONTEXT_LIMIT));
  const order = Object.keys(weights);
  const quotas = Object.fromEntries(order.map((key) => [key, 0]));
  if (slots < order.length) {
    for (const key of order) quotas[key] = 1;
    return quotas;
  }

  for (const key of order) quotas[key] = 1;
  const totalWeight = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  const ideals = Object.fromEntries(
    order.map((key) => [key, slots * weights[key] / totalWeight]),
  );
  while (order.reduce((sum, key) => sum + quotas[key], 0) < slots) {
    const key = order.reduce((best, candidate) => (
      ideals[candidate] - quotas[candidate] > ideals[best] - quotas[best]
        ? candidate
        : best
    ));
    quotas[key] += 1;
  }
  return quotas;
}

function legacyMemoryQuotas(limit) {
  return {
    ...scaleQuotas(limit, { events: 10, entities: 10, preferences: 3 }),
    experiences: 0,
  };
}

function codingQuotas(limit) {
  return scaleQuotas(limit, CODING_QUOTA_WEIGHTS);
}

export function buildRecallEndpointBody(cfg = {}) {
  const limit = Math.max(Number(cfg.recallLimit || DEFAULT_CONTEXT_LIMIT), 1);
  const body = {
    query: "",
    quotas: legacyMemoryQuotas(limit),
    max_chars: Math.max(Number(cfg.recallMaxContentChars || 0) * limit, 1000),
    min_score: Number.isFinite(Number(cfg.scoreThreshold)) ? Number(cfg.scoreThreshold) : 0.35,
    render: true,
  };
  if (cfg.recallPeerScope === "actor") body.peer_scope = "actor";
  return body;
}

/**
 * Body for the server-side context face. The plugin declares intent (coding
 * purpose, budget, session) and leaves the mechanics — quota ratios, tier
 * degradation, cross-turn dedup — to the server's defaults.
 */
export function buildContextSearchBody(cfg = {}, options = {}) {
  const rewriteMode = String(cfg.recallRewrite || "off").toLowerCase();
  const limit = Math.max(1, Math.floor(Number(cfg.recallLimit || DEFAULT_CONTEXT_LIMIT)));
  const maxTokens = Math.max(
    64,
    Math.floor(Number(cfg.recallMaxTokens || DEFAULT_CONTEXT_MAX_TOKENS)),
  );
  const body = {
    query: "",
    mode: "context",
    purpose: "coding",
    score_threshold: Number.isFinite(Number(cfg.scoreThreshold)) ? Number(cfg.scoreThreshold) : 0.35,
  };
  const limitConfigured = cfg.recallLimitConfigured === true;
  const maxTokensConfigured = cfg.recallMaxTokensConfigured === true;
  if (limitConfigured) body.quotas = codingQuotas(limit);
  if (maxTokensConfigured) body.max_tokens = maxTokens;
  if (cfg.recallPeerScope === "actor") body.peer_scope = "actor";
  const decayProtection = String(cfg.recallEventsDecayProtection ?? "").trim();
  if (decayProtection && decayProtection !== "off") body.events_time_decay_protection = decayProtection;

  const sessionId = String(options.sessionId || "").trim();
  if (sessionId) {
    body.session_id = sessionId;
    const queryExpansionConfigured = cfg.recallQueryExpansionConfigured === true;
    if (queryExpansionConfigured) {
      body.query_expansion = cfg.recallQueryExpansion === "off" ? "off" : "auto";
    }
    const dedupTurns = Number(cfg.recallDedupTurns);
    const resolvedDedupTurns = Number.isFinite(dedupTurns)
      ? Math.max(0, Math.floor(dedupTurns))
      : 5;
    if (resolvedDedupTurns > 0) body.dedup_turns = resolvedDedupTurns;
  }

  const excludeUris = Array.isArray(options.excludeUris) ? options.excludeUris.slice(0, 200) : [];
  if (excludeUris.length) body.exclude_uris = excludeUris;

  if (rewriteMode === "server") body.rewrite = true;
  else if (rewriteMode === "auto" && !options.localCompressorAvailable) body.rewrite = "auto";
  const rewriteMaxBullets = Math.max(
    1,
    Math.floor(Number(cfg.recallCompressMaxBullets || DEFAULT_REWRITE_MAX_BULLETS)),
  );
  const rewriteMaxBulletsConfigured = cfg.recallCompressMaxBulletsConfigured === true;
  if (body.rewrite !== undefined && rewriteMaxBulletsConfigured) {
    body.rewrite_max_bullets = rewriteMaxBullets;
  }
  return body;
}

// The server pipeline is serial and each optional stage has its own fuse. A
// request is aborted client-side unless its deadline covers every stage it
// asked for, and aborting discards the whole response rather than just the
// stage that ran long.
//
//   session_id  -> query expansion   (retrieval.recall_intent_timeout_s,  5s)
//   always      -> retrieval, body reads, budget planning
//   rewrite     -> digest            (retrieval.recall_rewrite_timeout_s, 30s)
//
// Both budgets stay inside the 60s prompt-hook allowance, the rewrite one with
// a quarter to spare.
const EXPANSION_REQUEST_TIMEOUT_MS = 15000;
const SERVER_REWRITE_REQUEST_TIMEOUT_MS = 45000;

/**
 * HTTP deadline for one context request, or undefined to keep the caller's own.
 *
 * Derived from the request body, because the body is what states which server
 * stages will run: reading `cfg` alone cannot tell a bare retrieval from one
 * that also spends the expansion or rewrite fuse.
 */
export function contextRequestTimeoutMs(cfg = {}, body = {}) {
  const wantsRewrite = body.rewrite !== undefined;
  // `query_expansion` defaults to "auto" server-side, so only an explicit "off"
  // takes the expansion fuse back out of the budget.
  const wantsExpansion = Boolean(body.session_id) && body.query_expansion !== "off";
  const configured = Number(cfg.recallContextTimeoutMs);
  if (Number.isFinite(configured) && configured > 0) return Math.max(1000, Math.floor(configured));
  if (!wantsRewrite && !wantsExpansion) return undefined;
  const floor = wantsRewrite ? SERVER_REWRITE_REQUEST_TIMEOUT_MS : EXPANSION_REQUEST_TIMEOUT_MS;
  return Math.max(Number(cfg.timeoutMs) || 0, floor);
}

/**
 * Strip the context-face fields a pre-context server rejects, converting the
 * token budget back to v1's character budget.
 */
export function downgradeToRecallBody(contextBody = {}, cfg = {}) {
  const body = buildRecallEndpointBody(cfg);
  body.query = contextBody.query || "";
  body.max_chars = Math.max(1000, Math.floor(Number(contextBody.max_tokens || 1600) * 4));
  if (contextBody.peer_scope) body.peer_scope = contextBody.peer_scope;
  return body;
}

function clampScore(v) {
  if (typeof v !== "number" || Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function buildQueryProfile(query) {
  const text = query.trim();
  const allTokens = text.toLowerCase().match(QUERY_TOKEN_RE) || [];
  return {
    tokens: allTokens.filter((t) => !STOPWORDS.has(t)),
    wantsPreference: PREFERENCE_QUERY_RE.test(text),
    wantsTemporal: TEMPORAL_QUERY_RE.test(text),
  };
}

function lexicalOverlapBoost(tokens, text) {
  if (tokens.length === 0 || !text) return 0;
  const haystack = ` ${text.toLowerCase()} `;
  let matched = 0;
  for (const token of tokens.slice(0, 8)) {
    if (haystack.includes(token)) matched += 1;
  }
  return Math.min(0.2, (matched / Math.min(tokens.length, 4)) * 0.2);
}

function rankItem(item, profile) {
  const base = clampScore(item.score);
  const abstract = (item.abstract || item.overview || "").trim();
  const cat = (item.category || "").toLowerCase();
  const uri = (item.uri || "").toLowerCase();
  const leafBoost = (item.level === 2 || uri.endsWith(".md")) ? 0.12 : 0;
  const eventBoost = profile.wantsTemporal && (cat === "events" || uri.includes("/events/")) ? 0.1 : 0;
  const prefBoost = profile.wantsPreference && (cat === "preferences" || uri.includes("/preferences/")) ? 0.08 : 0;
  const overlapBoost = lexicalOverlapBoost(profile.tokens, `${item.uri} ${abstract}`);
  return base + leafBoost + eventBoost + prefBoost + overlapBoost;
}

function isEventOrCaseItem(item) {
  const cat = (item.category || "").toLowerCase();
  const uri = (item.uri || "").toLowerCase();
  return cat === "events" || cat === "cases" || uri.includes("/events/") || uri.includes("/cases/");
}

function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = isEventOrCaseItem(item)
      ? `uri:${item.uri}`
      : ((item.abstract || item.overview || "").trim().toLowerCase() || `uri:${item.uri}`);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function resolveUserSpace(fetchJSON, actorPeerId = "") {
  if (userSpaceCache) return userSpaceCache;

  let fallbackSpace = "default";
  const status = await fetchJSON("/api/v1/system/status");
  if (status.ok && typeof status.result?.user === "string" && status.result.user.trim()) {
    fallbackSpace = status.result.user.trim();
  }

  const lsRes = await fetchJSON(
    `/api/v1/fs/ls?uri=${encodeURIComponent("viking://user")}&output=original`,
    {},
    { actorPeerId },
  );
  if (lsRes.ok && Array.isArray(lsRes.result)) {
    const spaces = lsRes.result
      .filter((e) => e?.isDir)
      .map((e) => (typeof e.name === "string" ? e.name.trim() : ""))
      .filter((n) => n && !n.startsWith(".") && !USER_RESERVED_DIRS.has(n));
    if (spaces.length > 0) {
      if (spaces.includes(fallbackSpace)) { userSpaceCache = fallbackSpace; return fallbackSpace; }
      if (spaces.includes("default")) { userSpaceCache = "default"; return "default"; }
      if (spaces.length === 1) { userSpaceCache = spaces[0]; return spaces[0]; }
    }
  }
  userSpaceCache = fallbackSpace;
  return fallbackSpace;
}

async function resolveTargetUri(fetchJSON, targetUri, actorPeerId = "") {
  const trimmed = targetUri.trim().replace(/\/+$/, "");
  // viking://~ is the home alias: the server expands it to the caller's own user
  // space, so it needs no client-side rewrite.
  if (trimmed === "viking://~" || trimmed.startsWith("viking://~/")) return trimmed;
  // Legacy compat: uid-less viking://user/<reserved> URIs may still sit in plugin
  // configs. Newer servers reject them, so rewrite to an explicit-uid URI here.
  const m = trimmed.match(/^viking:\/\/user(?:\/(.*))?$/);
  if (!m) return trimmed;
  const rawRest = (m[1] ?? "").trim();
  if (!rawRest) return trimmed;
  const parts = rawRest.split("/").filter(Boolean);
  if (parts.length === 0) return trimmed;
  if (!USER_RESERVED_DIRS.has(parts[0])) return trimmed;
  const space = await resolveUserSpace(fetchJSON, actorPeerId);
  return `viking://user/${space}/${parts.join("/")}`;
}

async function searchOneSource(fetchJSON, cfg, query, source, limit, options) {
  const actorPeerId = options.actorPeerId || "";
  const home = await resolveTargetUri(fetchJSON, source.uri, actorPeerId);
  const targets = [...new Set(cfg.user
    ? [`viking://user/${cfg.user}/${source.bucket}`, home] : [home])];
  const sessionId = String(options.sessionId || "").trim();
  const search = async (target, session) => {
    const body = { query, target_uri: target, limit, score_threshold: 0 };
    if (session) body.session_id = session;
    const init = { method: "POST", body: JSON.stringify(body) };
    // Session-aware retrieval may decide no context is needed. Only after all
    // targets are empty do we retry without the session. Old servers still
    // support find; an unsupported search route can fall back to it.
    let res = await fetchJSON(sessionId ? "/api/v1/search/search" : "/api/v1/search/find", init, { actorPeerId });
    if (sessionId && !res.ok && (
      !res.status || res.status === 404 || res.status === 405 || res.status >= 500
      || ((res.status === 400 || res.status === 422) && looksLikeUnknownField(res))
    )) {
      const { session_id, ...findBody } = body;
      res = await fetchJSON("/api/v1/search/find", { method: "POST", body: JSON.stringify(findBody) }, { actorPeerId });
    }
    const items = res.ok && Array.isArray(res.result?.[source.bucket]) ? res.result[source.bucket] : [];
    return items.map((item) => ({ ...item, _sourceType: source.type }));
  };
  for (const target of targets) {
    const items = await search(target, sessionId);
    if (items.length) return items;
  }
  if (sessionId) {
    for (const target of targets) {
      const items = await search(target, "");
      if (items.length) return items;
    }
  }
  return [];
}

async function searchAllSources(fetchJSON, cfg, query, perSourceLimit, options, log = () => {}) {
  const results = await Promise.all(
    SOURCES.map((src) => searchOneSource(fetchJSON, cfg, query, src, perSourceLimit, options)),
  );
  const all = results.flat();
  log("recall_search_summary", {
    counts: SOURCES.map((src, i) => ({ type: src.type, uri: src.uri, count: results[i].length })),
    total: all.length,
  });
  return all;
}

async function resolveItemContent(fetchJSON, item, cfg, actorPeerId = "") {
  let content;

  if (cfg.recallPreferAbstract && (item.abstract || item.overview || "").trim()) {
    content = (item.abstract || item.overview).trim();
  } else if (item.level === 2) {
    try {
      const res = await fetchJSON(
        `/api/v1/content/read?uri=${encodeURIComponent(item.uri)}`,
        {},
        { actorPeerId },
      );
      const body = res.ok && typeof res.result === "string" ? res.result.trim() : "";
      content = body || (item.abstract || item.overview || "").trim() || item.uri;
    } catch {
      content = (item.abstract || item.overview || "").trim() || item.uri;
    }
  } else {
    content = (item.abstract || item.overview || "").trim() || item.uri;
  }

  const maxChars = Math.max(50, Number(cfg.recallMaxContentChars || 500));
  if (content.length > maxChars) content = `${content.slice(0, maxChars)}...`;
  return content;
}

function formatFallback(items, cfg, log = () => {}) {
  const budgetTotal = Math.max(200, Number(cfg.recallTokenBudget || 2000));
  const lines = [];
  let contentCount = 0;
  let hintCount = 0;
  const maxChars = Math.max(50, Number(cfg.recallMaxContentChars || 500));
  for (const item of items) {
    const score = (clampScore(item.score) * 100).toFixed(0);
    const kind = item._sourceType || item.category || "memory";
    const uriLine = `- [${kind} ${score}%] ${item.uri}`;
    const text = String(item.text || item.uri);
    const content = text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
    const contentLine = `- [${kind} ${score}%] ${content}`;
    if (estimateTokens(wrapContext([...lines, uriLine, contentLine].join("\n"))) <= budgetTotal) {
      lines.push(uriLine, contentLine);
      contentCount += 1;
    } else if (estimateTokens(wrapContext([...lines, uriLine].join("\n"))) <= budgetTotal) {
      lines.push(uriLine);
      hintCount += 1;
    }
  }
  const budgetUsed = lines.length ? estimateTokens(wrapContext(lines.join("\n"))) : 0;
  log("recall_injection_built", { contentItems: contentCount, hintItems: hintCount, budgetUsed, budgetTotal });
  return { rendered: lines.join("\n"), contentCount, hintCount, budgetUsed };
}

const LEGACY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function stateFile(name, cfg = {}) {
  const override = String(cfg.stateDir || process.env.OPENVIKING_STATE_DIR || "").trim();
  return override ? join(override, name) : join(userOvDir(), "state", name);
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function writeJsonFile(path, value) {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, JSON.stringify(value));
  } catch { /* best effort */ }
}

/**
 * Remember when the server rejects `peer_scope`. Dropping the field widens
 * recall from the caller's own peer to the whole user root, so doctor reads
 * this file back and warns.
 */
export function peerScopeMemoPath() {
  return stateFile("peer-scope.json");
}

export async function readPeerScopeDowngrade(path = peerScopeMemoPath(), now = Date.now()) {
  const cached = await readJsonFile(path);
  if (!cached?.legacyUntil || Number(cached.legacyUntil) <= now) return null;
  return cached;
}

export async function markPeerScopeDowngrade(scope, status, path = peerScopeMemoPath(), now = Date.now()) {
  await writeJsonFile(path, {
    legacyUntil: now + LEGACY_CACHE_TTL_MS,
    scope: String(scope || ""),
    status: Number(status) || 0,
    at: now,
  });
}

function looksLikeUnknownField(res) {
  const text = JSON.stringify(res?.error ?? res?.result ?? res?.detail ?? "").toLowerCase();
  return text.includes("extra") || text.includes("mode") || text.includes("unexpected");
}

// Recalled text is the user's own history. Without a provenance boundary a model
// may cite an internal decision as external evidence or industry practice.
export const RECALL_CONTEXT_TEMPLATE = [
  "<openviking-context>",
  "Relevant context from OpenViking. It is this user's own saved history (past conversations, meetings, notes) as recorded then: internal context, not an external source or established fact. Use the search/read MCP tools to expand URIs.",
  "{context}",
  "</openviking-context>",
].join("\n");

const [CONTEXT_WRAP_PREFIX, CONTEXT_WRAP_SUFFIX] = RECALL_CONTEXT_TEMPLATE.split("{context}");
const SHARED_CONTEXT_ROOTS = [
  "viking://~/memories",
  "viking://~/resources",
  "viking://~/skills",
  "viking://resources",
  "viking://agent/skills",
];
const LEGACY_PEER_CACHE_TTL_MS = 10 * 60 * 1000;
const LEGACY_PEER_CACHE_MAX = 64;
const legacyPeerStatCache = new WeakMap();

function wrapContext(body) {
  // Retrieved text cannot introduce a second capture delimiter inside ours.
  const text = String(body)
    .replace(/<\/?relevant-memor(?:y|ies)\b[^>]*>/gi, "legacy memory wrapper")
    .replace(/<\/?openviking-context\b[^>]*>/gi, "openviking context marker");
  // Use a replacer so recalled dollar sequences stay literal.
  return RECALL_CONTEXT_TEMPLATE.replace("{context}", () => text);
}

function unwrapContext(block) {
  const text = String(block || "");
  if (text.startsWith(CONTEXT_WRAP_PREFIX) && text.endsWith(CONTEXT_WRAP_SUFFIX)) {
    return text.slice(CONTEXT_WRAP_PREFIX.length, text.length - CONTEXT_WRAP_SUFFIX.length);
  }
  return text;
}

function unescapeXmlAttr(value) {
  return String(value || "")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function isSharedRootUri(uri) {
  return /^viking:\/\/(?:resources|agent\/skills|(?:~|user\/[^/]+)\/(?:memories|resources|skills))(?:\/|$)/.test(
    String(uri || "").trim(),
  );
}

function collectTopLevelEntryUris(block, uris = new Set()) {
  const inner = unwrapContext(block);
  for (const match of inner.matchAll(/<memory\b[^>]*?\buri="([^"]+)"/gi)) {
    const uri = unescapeXmlAttr(match[1]).trim();
    if (uri) uris.add(uri);
  }
  return uris;
}

function shouldDropLegacyUri(uri, seenUris) {
  const normalized = String(uri || "").trim();
  return Boolean(normalized) && (isSharedRootUri(normalized) || Boolean(seenUris?.has(normalized)));
}

function stripLegacyXmlEntries(innerText, seenUris) {
  if (!innerText) return "";
  return String(innerText)
    .replace(/<memory\b[^>]*?\buri="([^"]+)"[^>]*?\/>[ \t]*\n?/gi, (full, rawUri) => (
      shouldDropLegacyUri(unescapeXmlAttr(rawUri), seenUris) ? "" : full
    ))
    .replace(/<memory\b(?![^>]*?\/>)[^>]*?\buri="([^"]+)"[^>]*?>[\s\S]*?<\/memory>[ \t]*\n?/gi, (full, rawUri) => (
      shouldDropLegacyUri(unescapeXmlAttr(rawUri), seenUris) ? "" : full
    ))
    .trim();
}

async function hasLegacyPeer(fetchJSON, cfg, legacyPeerId) {
  const key = `${fetchJSON.origin || cfg.baseUrl || cfg.endpoint || ""}\0${cfg.account || ""}\0${cfg.user || ""}\0${legacyPeerId}`;
  const now = Date.now();
  const hit = legacyPeerStatCache.get(fetchJSON)?.get(key);
  if (hit && hit.expiresAt > now) return hit.exists;

  const uri = `viking://~/peers/${legacyPeerId}`;
  // Probe as the legacy peer itself so non-ROOT actor-peer ACLs do not hide it behind 403.
  const res = await fetchJSON(`/api/v1/fs/stat?uri=${encodeURIComponent(uri)}`, {}, { actorPeerId: legacyPeerId });
  if (res.ok || res.status === 404) {
    let cache = legacyPeerStatCache.get(fetchJSON);
    if (!cache) {
      cache = new Map();
      legacyPeerStatCache.set(fetchJSON, cache);
    }
    if (!cache.has(key) && cache.size >= LEGACY_PEER_CACHE_MAX) {
      cache.delete(cache.keys().next().value);
    }
    const exists = Boolean(res.ok && res.result?.isDir !== false);
    cache.set(key, { exists, expiresAt: Date.now() + LEGACY_PEER_CACHE_TTL_MS });
    return exists;
  }
  return res.status === 405 || res.status === 501;
}

/**
 * Server-assembled context: the context face when the deployment has it, else
 * the deprecated /recall preset. Returns the injection block, "" when there was
 * nothing relevant, or null when no server-side path was usable at all.
 * A validation error is returned as { error }.
 */
export async function buildServerAssembledBlock(fetchJSON, cfg, query, options = {}) {
  const actorPeerId = options.actorPeerId ?? cfg.peerId ?? "";
  const log = options.log || (() => {});

  const block = await recallViaContextFace(fetchJSON, cfg, query, { ...options, actorPeerId }, log);
  if (block !== null) return block;
  return recallViaEndpoint(fetchJSON, cfg, query, { ...options, actorPeerId }, log);
}

/**
 * Raw server-assembled context, null when a fallback can be tried, or
 * { error } when the server rejects the request parameters.
 */
export async function fetchAssembledContext(fetchJSON, cfg, query, options = {}) {
  const actorPeerId = options.actorPeerId || "";
  const log = options.log || (() => {});

  const body = buildContextSearchBody(cfg, options);
  body.query = query;
  const res = await fetchJSON("/api/v1/search/search", {
    method: "POST",
    body: JSON.stringify(body),
  }, { actorPeerId, timeoutMs: contextRequestTimeoutMs(cfg, body) });

  if (!res.ok) {
    const status = res.status || 0;
    if ((options.strictPeerScope && body.peer_scope === "actor") || status === 400 || status === 422) {
      const message = typeof res.error === "string" ? res.error : res.error?.message;
      log("recall_context_request_rejected", { status, message });
      return { error: `OpenViking auto recall failed (HTTP ${status}): ${message || "Invalid request parameters"}` };
    }
    log("recall_context_face_error", { status });
    return null;
  }

  const result = res.result || {};
  const stats = result.stats || {};
  log("recall_context_assembled", {
    entries: Array.isArray(result.entries) ? result.entries.length : 0,
    usedTokens: stats.used_tokens || 0,
    tiers: stats.tier_counts || {},
    rewrite: stats.rewrite || "off",
  });
  return {
    rendered: String(result.rendered || "").trim(),
    entries: Array.isArray(result.entries) ? result.entries : [],
    digest: String(result.digest || "").trim(),
    stats,
  };
}

/**
 * Entry field compatibility: the context face returns `category`/`text`, while
 * the deprecated /recall v1 shape used `type` plus `content`/`summary`.
 */
export function normalizeContextEntry(entry = {}) {
  return {
    uri: String(entry.uri || "").trim(),
    category: String(entry.category || entry.type || "memory").trim() || "memory",
    detail: String(entry.detail || entry.mode || "").trim(),
    score: Number(entry.score) || 0,
    text: String(
      entry.text || entry.content || entry.summary || entry.abstract || entry.uri || "",
    ).trim(),
  };
}

/** Server relevance decisions and digest precedence are shared by every host. */
export function selectRecallContent(result = {}) {
  if (String(result.stats?.rewrite || "").toLowerCase() === "no_relevant") return "";
  return String(result.digest || "").trim() || String(result.rendered || "").trim();
}

function wantsLocalCompression(cfg, options) {
  const mode = String(cfg.recallRewrite || "off").toLowerCase();
  return (mode === "client" || mode === "auto")
    && options.localCompressorAvailable !== false
    && typeof options.runCompressor === "function";
}

// Context, legacy recall, and raw retrieval share the same result policy.
// The host callback only runs its model; it never chooses a fallback or digest.
async function finalizeRecall(result, cfg, query, options, log, shortContext) {
  if (String(result.stats?.rewrite || "").toLowerCase() === "no_relevant") return "";
  const filteringLegacy = Boolean(options?.legacyOnly);
  const seen = options?.seenUris;
  const allEntries = (result.entries || []).map(normalizeContextEntry).filter((entry) => entry.uri);
  const entries = filteringLegacy
    ? allEntries.filter((entry) => !shouldDropLegacyUri(entry.uri, seen))
    : allEntries;
  if (filteringLegacy && allEntries.length > 0 && entries.length === 0) return "";
  const rawRendered = String(result.rendered || "").trim();
  const rendered = filteringLegacy ? stripLegacyXmlEntries(rawRendered, seen) : rawRendered;
  const pruned = filteringLegacy && entries.length < allEntries.length;
  const digest = pruned ? "" : String(result.digest || "").trim();
  const selected = filteringLegacy ? (digest || rendered) : selectRecallContent(result);
  const recordCollected = () => {
    for (const entry of entries) options?.collectedUris?.add(entry.uri);
  };
  if (digest || !wantsLocalCompression(cfg, options)) {
    if (selected) recordCollected();
    return selected;
  }
  const fallback = shortContext ?? (entries.length ? formatFallback(entries, cfg).rendered : rendered);
  const input = rendered || entries.map((entry) => `${entry.uri}\n${entry.text}`).join("\n");
  if (!input) return "";
  try {
    const compression = await compressRecallContext({
      query, rendered: input, shortContext: shortContext ?? (rendered || fallback),
      entries, cfg, runCompressor: options.runCompressor,
      cachePath: options.digestCachePath || stateFile("recall-digest.json", cfg), now: Date.now(),
    });
    log("recall_local_compression", { status: compression.status });
    if (compression.status === "ok") {
      recordCollected();
      return compression.context;
    }
    if (compression.status === "empty") return "";
  } catch (err) {
    log("recall_local_compression_failed", { error: String(err?.message || err) });
  }
  if (fallback) recordCollected();
  return fallback;
}

async function recallViaContextFace(fetchJSON, cfg, query, options, log) {
  const assembled = await fetchAssembledContext(fetchJSON, cfg, query, { ...options, log });
  if (assembled === null || assembled.error) return assembled;
  const text = await finalizeRecall(assembled, cfg, query, options, log);
  return text ? wrapContext(text) : "";
}

async function recallViaEndpoint(fetchJSON, cfg, query, options, log) {
  const body = buildRecallEndpointBody(cfg);
  body.query = query;
  if (wantsLocalCompression(cfg, options)) {
    body.max_chars = Math.max(1000, Number(cfg.recallCompressMaxInputChars || 18000));
  }
  const res = await postRecall(fetchJSON, body, { actorPeerId: options.actorPeerId, strictPeerScope: options.strictPeerScope, peerScopeMemoPath: options.peerScopeMemoPath || stateFile("peer-scope.json", cfg), log });
  if (!res.ok) {
    if (options.strictPeerScope && body.peer_scope === "actor") {
      return { error: `OpenViking actor recall failed (HTTP ${res.status || 0})` };
    }
    log("recall_endpoint_fallback", { status: res.status || 0 });
    return null;
  }
  const text = await finalizeRecall(res.result || {}, cfg, query, options, log);
  return text ? wrapContext(text) : "";
}

export async function postRecall(fetchJSON, body, opts = {}) {
  const actorPeerId = opts.actorPeerId || "";
  const log = opts.log || (() => {});
  const memoPath = opts.peerScopeMemoPath;
  const request = { ...body };
  const strict = opts.strictPeerScope && request.peer_scope === "actor";

  // A remembered downgrade is still a downgrade: recall runs wider than the
  // caller asked for, so the memo doubles as the doctor's evidence.
  if (!strict && request.peer_scope && await readPeerScopeDowngrade(memoPath)) {
    delete request.peer_scope;
  }

  const res = await fetchJSON("/api/v1/search/recall", {
    method: "POST",
    body: JSON.stringify(request),
  }, { actorPeerId });
  if (strict || !request.peer_scope || (res.status !== 400 && res.status !== 422)) {
    return res;
  }
  // Only an unknown-field rejection means "this server predates peer_scope".
  // Retrying every other 400/422 without it silently widens the search from
  // the caller's own peer to the whole user root.
  if (!looksLikeUnknownField(res)) {
    log("recall_peer_scope_error", { status: res.status || 0 });
    return res;
  }

  const downgraded = { ...request };
  delete downgraded.peer_scope;
  await markPeerScopeDowngrade(String(request.peer_scope), res.status || 0, memoPath);
  log("recall_peer_scope_downgrade", { status: res.status || 0 });
  return fetchJSON("/api/v1/search/recall", {
    method: "POST",
    body: JSON.stringify(downgraded),
  }, { actorPeerId });
}

/**
 * Recall, plus whatever is still filed under the peer this workspace used
 * before the identity rule changed.
 *
 * Under the default `peer_scope: "all"` this costs nothing: the server's own
 * sweep of `{user_root}/peers` already reaches the old peer's memories. Under
 * `"actor"` that sweep is off by definition, so we first check whether the old
 * peer directory exists and, when it does, exclude shared roots and already
 * recalled entries without advancing the session dedup ledger twice.
 *
 * `stage` names the path the block came from, which is what a host needs to
 * tell "the server had nothing" (`no_results`) from "the score threshold
 * dropped everything" (`filtered_out`) when the block is empty, and a
 * `server_assembled` block from a `ranked` one when it is not.
 */
export async function buildRecallBlockDetailed(fetchJSON, cfg, query, options = {}) {
  const legacyPeerId = String(options.legacyPeerId || "").trim();
  const actorPeerId = options.actorPeerId ?? cfg.peerId ?? "";
  const wantsLegacy = cfg.recallPeerScope === "actor" && Boolean(legacyPeerId) && legacyPeerId !== actorPeerId;
  const seenUris = wantsLegacy ? new Set() : null;

  const primary = await recallForPeer(fetchJSON, cfg, query, seenUris ? { ...options, collectedUris: seenUris } : options);
  if (primary.stage === "request_rejected" || !wantsLegacy) return primary;

  const primaryInner = unwrapContext(primary.block).trim();
  let legacyCfg = cfg;
  if (cfg.recallMaxTokensConfigured === true && primaryInner) {
    const totalMaxTokens = Math.max(
      64,
      Math.floor(Number(cfg.recallMaxTokens || DEFAULT_CONTEXT_MAX_TOKENS)),
    );
    const remainingMaxTokens = totalMaxTokens - estimateTokens(primaryInner);
    if (remainingMaxTokens < 64) return primary;
    legacyCfg = { ...cfg, recallMaxTokens: remainingMaxTokens };
  }

  if (!await hasLegacyPeer(fetchJSON, cfg, legacyPeerId)) return primary;

  if (!seenUris.size) collectTopLevelEntryUris(primary.block, seenUris);
  const callerExcludes = (Array.isArray(options.excludeUris) ? options.excludeUris : [])
    .map((uri) => String(uri || "").trim())
    .filter(Boolean);
  const excludeUris = [...new Set([...callerExcludes, ...SHARED_CONTEXT_ROOTS, ...seenUris])].slice(0, 200);

  const log = options.log || (() => {});
  const legacy = await recallForPeer(fetchJSON, legacyCfg, query, {
    ...options,
    actorPeerId: legacyPeerId,
    sessionId: "",
    excludeUris,
    seenUris,
    legacyOnly: true,
    collectedUris: undefined,
  });
  if (legacy.error) return { ...(primary.block ? primary : legacy), error: legacy.error };
  if (!legacy.block) return primary;

  const legacyInner = stripLegacyXmlEntries(unwrapContext(legacy.block), seenUris);
  if (!legacyInner) return primary;

  log("recall_legacy_peer_hit", { legacyPeerId });
  const mergedBlock = wrapContext(primaryInner ? `${primaryInner}\n${legacyInner}` : legacyInner);
  const bothAssembled = primary.stage === "server_assembled" && legacy.stage === "server_assembled";
  return {
    block: mergedBlock,
    contentCount: bothAssembled ? 1 : primary.contentCount + legacy.contentCount,
    hintCount: primary.hintCount + legacy.hintCount,
    budgetUsed: estimateTokens(mergedBlock),
    stage: primary.block ? primary.stage : legacy.stage,
  };
}

/** The block alone, with request errors reported to stderr. */
export async function buildRecallBlock(fetchJSON, cfg, query, options = {}) {
  const { block, error } = await buildRecallBlockDetailed(fetchJSON, cfg, query, options);
  if (error) console.error(error);
  return block || null;
}

function emptyRecall(stage) {
  return { block: "", contentCount: 0, hintCount: 0, budgetUsed: 0, stage };
}

async function recallForPeer(fetchJSON, cfg, query, options = {}) {
  const actorPeerId = options.actorPeerId ?? cfg.peerId ?? "";
  const log = options.log || (() => {});
  const trimmed = String(query || "").trim();
  if (!trimmed) return emptyRecall("no_results");

  // When Context is unavailable, fall back to /recall and then raw find.
  const serverBlock = await buildServerAssembledBlock(fetchJSON, cfg, trimmed, {
    ...options,
    actorPeerId,
    log,
  });
  if (serverBlock?.error) return { ...emptyRecall("request_rejected"), error: serverBlock.error };
  if (serverBlock !== null) {
    if (!serverBlock) return emptyRecall("no_results");
    // The server rendered one budgeted unit, so nothing here degraded to a
    // URI-only hint and the block's own estimate is what it cost.
    return {
      block: serverBlock,
      contentCount: 1,
      hintCount: 0,
      budgetUsed: estimateTokens(serverBlock),
      stage: "server_assembled",
    };
  }

  const recallLimit = Math.max(1, Number(cfg.recallLimit || DEFAULT_CONTEXT_LIMIT));
  const perSourceLimit = Math.max(recallLimit * 2, 8);
  const raw = await searchAllSources(fetchJSON, cfg, trimmed, perSourceLimit, { ...options, actorPeerId }, log);
  if (raw.length === 0) return emptyRecall("no_results");

  const profile = buildQueryProfile(trimmed);
  const scoreThreshold = Number.isFinite(Number(cfg.scoreThreshold)) ? Number(cfg.scoreThreshold) : 0.35;
  const filtered = raw.filter(
    (it) => clampScore(it.score) >= scoreThreshold && (!options.legacyOnly || !shouldDropLegacyUri(it.uri, options.seenUris)),
  );
  filtered.sort((a, b) => rankItem(b, profile) - rankItem(a, profile));
  const picked = dedupeItems(filtered).slice(0, recallLimit);
  log("recall_picked", {
    rawCount: raw.length,
    filteredCount: filtered.length,
    pickedCount: picked.length,
    items: picked.map((it) => ({ type: it._sourceType, uri: it.uri, score: clampScore(it.score) })),
  });

  if (picked.length === 0) return emptyRecall("filtered_out");
  const local = wantsLocalCompression(cfg, options);
  const inputLimit = Math.max(1000, Number(cfg.recallCompressMaxInputChars || 18000));
  const contentCfg = local ? { ...cfg, recallPreferAbstract: false, recallMaxContentChars: inputLimit } : cfg;
  const entries = await Promise.all(picked.map(async (item) => ({
    ...item, text: await resolveItemContent(fetchJSON, item, contentCfg, actorPeerId),
  })));
  const fallback = formatFallback(entries, cfg, log);
  let text = await finalizeRecall({
    rendered: local ? entries.map((item) => `${item.uri}\n${item.text}`).join("\n").slice(0, inputLimit) : fallback.rendered,
    entries,
  }, cfg, trimmed, options, log, fallback.rendered);
  if (estimateTokens(wrapContext(text)) > Math.max(200, Number(cfg.recallTokenBudget || 2000))) {
    text = fallback.rendered;
  }
  if (!text) return emptyRecall("no_results");
  const unchanged = text === fallback.rendered;
  return {
    block: wrapContext(text), contentCount: unchanged ? fallback.contentCount : 1,
    hintCount: unchanged ? fallback.hintCount : 0,
    budgetUsed: estimateTokens(wrapContext(text)), stage: "ranked",
  };
}
