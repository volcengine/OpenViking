// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
/** Model-delivery provenance and opt-in, at-most-once usage reporting. */
import { createHash } from "node:crypto";

const BATCH_SIZE = 50;
const TIMEOUT_MS = 1000;
const MAX_TURNS = 256;
const URI_RE = /viking:\/\/[^\s<>"'`\])，。；]+/gu;

export function usageTurnId(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const uriOf = (value) => typeof value === "string" && value.startsWith("viking://")
  ? value.trim().replace(/(?<=viking:\/\/.+)\/$/, "") : "";
const bodyOf = (entry) => String(entry?.text || entry?.content || entry?.summary || entry?.abstract || entry?.overview || "").trim();
const failedBody = text => !String(text || "").trim() || /^\s*(?:ERROR:|Error:|\(nothing found at |\(no abstract\)|\[audio content omitted|\[unsupported MCP)/.test(text);

function formattedToolSources(text, name, args) {
  const sources = [];
  const request = args.uri ?? args.uris;
  const allowed = new Set((Array.isArray(request) ? request : typeof request === "string" ? [request] : []).map(uriOf));
  const requested = uri => !allowed.size || allowed.has(uriOf(uri));
  if (/(?:read|expand|history)$/.test(name)) {
    for (const match of text.matchAll(/^=== (viking:\/\/[^\n]+) ===\n([\s\S]*?)(?=^=== viking:\/\/|$(?![\s\S]))/gm)) {
      if (requested(match[1]) && !failedBody(match[2])) sources.push({ uri: uriOf(match[1]), text: match[2].trimEnd() });
    }
    for (const match of text.matchAll(/--- START OF (viking:\/\/[^\n]+) ---\n([\s\S]*?)--- END OF \1 ---/g)) {
      if (requested(match[1]) && !failedBody(match[2])) sources.push({ uri: uriOf(match[1]), text: match[2].trimEnd() });
    }
  }
  if (/(?:find|search|recall)$/.test(name)) {
    for (const match of text.matchAll(/^- \[(?:memory|resource|skill)[^\]\n]*\] (viking:\/\/[^\s]+)[^\n]*\n([\s\S]*?)(?=^- \[(?:memory|resource|skill)|$(?![\s\S]))/gm)) {
      if (!failedBody(match[2])) sources.push({ uri: uriOf(match[1]), text: match[2].trimEnd() });
    }
    for (const match of text.matchAll(/<memory\b([^>]*)>([\s\S]*?)<\/memory>/g)) {
      const uri = uriOf(match[1].match(/\buri="([^"]+)"/)?.[1]);
      if (uri && !failedBody(match[2]) && !/\bdetail="uri"/.test(match[1])) sources.push({ uri, text: match[0] });
    }
    if (args.mode === "context" || name.endsWith("recall")) {
      for (const line of text.split(/\r?\n/)) {
        const citation = /^\s*[-*]\s+.+?(?:来源[：:]|Source:|\[source:)\s*(viking:\/\/[^\s\]]+)/i.exec(line);
        if (citation) sources.push({ uri: uriOf(citation[1]), text: line });
      }
    }
  }
  if (name.endsWith("rule_search")) {
    for (const match of text.matchAll(/^## \[[^\n]+\] [^\n]*\n\nConstraint:\n([\s\S]*?)(?=^## \[|$(?![\s\S]))/gm)) {
      const uri = /^Compiled Rule URI: (viking:\/\/[^\n]+)/m.exec(match[0])?.[1];
      if (uri && match[1].trim()) sources.push({ uri: uriOf(uri), text: match[0].trimEnd() });
    }
  }
  if (name.endsWith("grep")) {
    for (const match of text.matchAll(/^(viking:\/\/[^\s]+)(?: tags=\[[^\n]*\])?\n((?:  L[^\n]+\n?)+)/gm)) {
      sources.push({ uri: uriOf(match[1]), text: match[2].trimEnd() });
    }
    for (const match of text.matchAll(/^\s*(viking:\/\/[^\n]+?)(?: tags=\[[^\n]*\])?:\n((?:\s+\d+:[^\n]*(?:\n|$))+)/gm)) {
      if (match[2].trim()) sources.push({ uri: uriOf(match[1]), text: match[2].trimEnd() });
    }
  }
  if (/(?:^|_)(?:list|ls)$/.test(name)) {
    for (const match of text.matchAll(/^\[(?:file|dir)\] (.+?) - (.+)$/gm)) {
      const label = match[1].trim();
      const uri = label.startsWith("viking://") ? uriOf(label)
        : `${uriOf(args.uri || "viking://").replace(/\/$/, "")}/${label}`;
      if (!failedBody(match[2])) sources.push({ uri, text: match[0] });
    }
    for (const match of text.matchAll(/^\[(?:file|dir)\] ([^\n]+)\n(  - [^\n]+)/gm)) {
      const label = match[1].replace(/ tags=\[.*$/, "").trim();
      const uri = label.startsWith("viking://") ? uriOf(label)
        : `${uriOf(args.uri || "viking://").replace(/\/$/, "")}/${label}`;
      if (!failedBody(match[2].slice(4))) sources.push({ uri, text: match[2] });
    }
  }
  if (name === "tree") {
    const root = /^Tree of (viking:\/\/\S+) /.exec(text)?.[1] || args.uri;
    const stack = [];
    let current = "";
    for (const line of text.split(/\r?\n/)) {
      const summary = /^\s+- (.+)/.exec(line);
      if (summary) { if (current && !failedBody(summary[1])) sources.push({ uri: current, text: line }); continue; }
      const entry = /^( *)(.+?)(?: \(\d+ B\)|\/)(?: tags=\[.*\])?$/.exec(line);
      if (!entry || !root) continue;
      const depth = entry[1].length / 2;
      stack.length = depth;
      stack[depth] = entry[2];
      current = `${uriOf(root)}/${stack.join("/")}`;
    }
  }
  if (/(?:find|search|recall)$/.test(name)) for (const line of text.split(/\r?\n/)) {
    const row = /^\s*\d+\s+(?:memory|resource|skill)\s+(viking:\/\/\S+)\s+[012]\s+[\d.eE+-]+\s+(.+)$/.exec(line);
    if (row && !failedBody(row[2]) && row[2] !== "(no summary)") sources.push({ uri: uriOf(row[1]), text: line });
  }
  return sources;
}

/** Sources carry the exact retained fragment, so later budget cuts remove their attribution too. */
export function deliveredUris(text, sources = []) {
  const output = String(text || "");
  return [...new Set(sources.filter(source => source?.text?.trim() && output.includes(source.text))
    .map(source => uriOf(source.uri)).filter(Boolean))];
}

/** Attribute only validated result entries, never URI references inside arbitrary document prose. */
export function contextUsageSources(result = {}) {
  if (result.stats?.rewrite === "no_relevant") return [];
  const text = String(result.digest || result.rendered || "").trim();
  if (!text) return [];
  const entries = new Map((result.entries || []).map(entry => [uriOf(entry.uri), entry]));
  const sources = [];
  if (result.digest) {
    for (const line of text.split(/\r?\n/)) {
      if (!/^\s*[-*]\s+/.test(line)) continue;
      if (!line.replace(URI_RE, "").replace(/来源|source/gi, "").replace(/[\s\p{P}]/gu, "")) continue;
      for (const raw of line.match(URI_RE) || []) {
        let uri = raw;
        try { uri = decodeURI(raw); } catch { /* malformed escapes cannot create a source */ }
        uri = uriOf(uri);
        const entry = entries.get(uri);
        if (entry && entry.detail !== "uri" && entry.mode !== "uri") sources.push({ uri, text: line });
      }
    }
    return sources;
  }
  for (const match of text.matchAll(/<memory\b([^>]*)>([\s\S]*?)<\/memory>/g)) {
    const uri = uriOf(match[1].match(/\buri="([^"]+)"/)?.[1]);
    if (entries.has(uri) && match[2].trim() && !/\bdetail="uri"/.test(match[1])) {
      sources.push({ uri, text: match[0] });
    }
  }
  // Legacy recall responses use plain URI-prefixed lines instead of XML.
  if (!sources.length && !text.includes("<memory")) {
    for (const [uri, entry] of entries) {
      const body = bodyOf(entry);
      if (body && body !== uri && entry.detail !== "uri" && entry.mode !== "uri" && text.includes(body)) {
        sources.push({ uri, text: body });
      }
    }
  }
  return sources;
}

/** OpenViking tool results are model-visible too; failed results and pointer-only tools are excluded. */
export function toolUsageSources(toolName, args = {}, output) {
  if (!output || output.isError || output.error || output.status === "error") return [];
  const name = String(toolName || "").replace(/^.*mcp__[^_]+__/, "").replace(/^(?:openviking_+|ov_)/, "");
  if (!/(?:^|_)(?:read|multi_read|find|search|grep|abstract|overview|recall|expand|history|list|ls|tree)$/.test(name)) return [];
  const sources = [];
  const visit = (value) => {
    if (!value || typeof value !== "object" || value.success === false || value.isError || value.error) return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const uri = uriOf(value.resolved_uri || value.uri || value.archive_uri);
    const text = bodyOf(value);
    if (uri && text && text !== uri && value.detail !== "uri") sources.push({ uri, text });
    for (const child of Object.values(value)) if (typeof child === "object") visit(child);
  };
  visit(output.structuredContent || output.result || output);
  const blocks = Array.isArray(output.content) ? output.content : [];
  const texts = typeof output === "string" ? [output]
    : typeof output.rendered === "string" ? [output.rendered]
    : typeof output.content === "string" ? [output.content]
    : blocks.filter(item => item.type === "text").map(item => String(item.text || ""));
  const requested = args.uri ?? args.uris;
  const requestedUris = Array.isArray(requested) ? requested : typeof requested === "string" ? [requested] : [];
  const singleUri = requestedUris.length === 1 ? uriOf(requestedUris[0]) : "";
  if (/(?:^|_)read$/.test(name) && singleUri) for (const block of blocks) {
    if ((block.type === "image" || block.type === "audio") && block.data) sources.push({ uri: singleUri, text: block.data });
  }
  for (const text of texts) {
    if (!singleUri || !/(?:^|_)(?:read|abstract|overview)$/.test(name)) {
      try { visit(JSON.parse(text)); } catch { /* human-readable tool result */ }
    }
    const frame = /^(?:=== (viking:\/\/[^\n]+) ===|--- START OF (viking:\/\/[^\n]+) ---)\n/.exec(text);
    const hasOwnFrame = frame && uriOf(frame[1] || frame[2]) === singleUri;
    if (/(?:^|_)(?:read|abstract|overview)$/.test(name) && singleUri && !failedBody(text)
      && text.trim() !== singleUri && !hasOwnFrame && !/^Source: viking:\/\/[^\n]+$/.test(text)) {
      sources.push({ uri: singleUri, text });
    }
    sources.push(...formattedToolSources(text, name, args));
  }
  if (/(?:^|_)read$/.test(name) && !singleUri && requestedUris.length) {
    let current = "";
    for (const block of blocks) {
      if (block.type === "text") {
        const header = /^=== (viking:\/\/[^\n]+) ===$/.exec(block.text?.trim());
        if (header) { current = requestedUris.includes(header[1]) ? uriOf(header[1]) : ""; continue; }
        if (current && !failedBody(block.text)) sources.push({ uri: current, text: block.text });
      } else if (current && (block.type === "image" || block.type === "audio") && block.data) {
        sources.push({ uri: current, text: block.data });
      }
    }
  }
  return sources;
}

/** Reserve before the first await: uncertain writes must not be retried and double-counted. */
export async function reportUsage(fetchJSON, cfg, { uris = [], turnId, state, retainedTurns, saveState, log = () => {}, actorPeerId } = {}) {
  if (cfg?.recallTrackUsage !== true || !turnId || !state) return;
  const unique = [...new Set(uris.map(uriOf).filter(Boolean))];
  if (!unique.length) return;
  const keyOf = turn => usageTurnId(cfg.baseUrl || cfg.endpoint, cfg.accountId || cfg.account, cfg.userId || cfg.user, cfg.apiKey, turn);
  const key = keyOf(turnId);
  let retainedChanged = false;
  if (retainedTurns) {
    const next = [...new Set(retainedTurns.map(keyOf))];
    retainedChanged = JSON.stringify(state.usageRetainedTurns) !== JSON.stringify(next);
    state.usageRetainedTurns = next;
  }
  const turns = state.usageTurns ||= {};
  const seen = new Set(turns[key] || []);
  const pending = unique.filter(uri => !seen.has(uri));
  if (!pending.length && !retainedChanged) return;
  if (pending.length) turns[key] = [...seen, ...pending];
  // A context-replay host retains deduplication for its live history, plus a bounded tail.
  const retained = new Set(state.usageRetainedTurns || []);
  for (const old of Object.keys(turns).filter(turn => !retained.has(turn)).slice(0, -MAX_TURNS)) delete turns[old];
  try {
    if (saveState) await saveState(state);
    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      const batch = pending.slice(offset, offset + BATCH_SIZE);
      const response = await fetchJSON("/api/v1/content/batch_set_tags", {
        method: "POST", body: JSON.stringify({ uris: batch, tags: ["use_count+=1"], mode: "append", recursive: false }),
      }, { timeoutMs: TIMEOUT_MS, actorPeerId });
      if (!response?.ok) {
        log("usage_report_failed", { count: batch.length, status: response?.status || 0 });
        continue;
      }
      const result = response.result || {};
      const items = result.items || [];
      log("usage_reported", {
        requested: batch.length, updated: items.filter(item => item.tags_updated === true).length,
        skipped: items.filter(item => item.tags_updated !== true).length, failed: result.failed?.length || 0,
      });
    }
  } catch (error) {
    log("usage_report_failed", { count: pending.length, error: String(error?.message || error) });
  }
}
