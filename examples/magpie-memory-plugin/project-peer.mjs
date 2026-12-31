/**
 * Optional project-based peer routing for capture (and peer profile recall).
 *
 * Pure and deterministic: the plan for a batch of new messages depends only on
 * the messages, `cwd`, the incoming cursor's `projectPeer` and `routing` config,
 * so flow retries/replays produce identical `turn.peer` values and cursors.
 */

const PEER_ID_RE = /^[a-zA-Z0-9_.@-]+$/;

const invalidConfig = () => Object.assign(new Error("OpenViking: invalid"), { code: "invalid" });

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function isValidPeerId(value) {
  return typeof value === "string" && PEER_ID_RE.test(value) && value !== "." && value !== ".." && value !== "__self" && value.length <= 255;
}

/** Collapse escaped or literal backslashes (also JSON-escaped paths) to forward slashes. */
export function normalizeSlashes(value) {
  return String(value ?? "").replace(/\\+/g, "/").replace(/\/+$/, "");
}

/**
 * Validate and normalize `plugin.magpie.projectPeerRouting`.
 * Returns undefined when absent (feature off); throws `code: "invalid"` on bad types.
 */
export function validateProjectPeerRouting(value) {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw invalidConfig();
  const enabled = value.enabled === undefined ? false : value.enabled;
  if (typeof enabled !== "boolean") throw invalidConfig();
  const rawProjects = value.projects === undefined ? [] : value.projects;
  if (!Array.isArray(rawProjects)) throw invalidConfig();
  const projects = rawProjects.map((entry) => {
    if (!isPlainObject(entry) || !isValidPeerId(entry.peerId)) throw invalidConfig();
    if (!Array.isArray(entry.roots) || entry.roots.length === 0) throw invalidConfig();
    const roots = entry.roots.map((root) => {
      if (typeof root !== "string" || /[\0\n\r]/.test(root)) throw invalidConfig();
      const normalized = normalizeSlashes(root.trim());
      // A bare drive root like "E:" or tiny string is too broad to route safely.
      if (normalized.length < 3 || /^[A-Za-z]:$/.test(normalized)) throw invalidConfig();
      return normalized;
    });
    let remote;
    if (entry.remote !== undefined) {
      if (typeof entry.remote !== "string" || !entry.remote.trim() || /[\0\n\r]/.test(entry.remote)) throw invalidConfig();
      remote = entry.remote.trim();
    }
    return { peerId: entry.peerId, roots: [...new Set(roots)], ...(remote ? { remote } : {}) };
  });
  const matchTextPaths = value.matchTextPaths === undefined ? true : value.matchTextPaths;
  const sticky = value.sticky === undefined ? true : value.sticky;
  const caseSensitive = value.caseSensitive === undefined ? false : value.caseSensitive;
  if (typeof matchTextPaths !== "boolean" || typeof sticky !== "boolean" || typeof caseSensitive !== "boolean") {
    throw invalidConfig();
  }
  const fallback = value.fallback === undefined ? "global" : value.fallback;
  if (typeof fallback !== "string" || !["global", "cwd"].includes(fallback) && !isValidPeerId(fallback)) {
    throw invalidConfig();
  }
  return { enabled, projects, matchTextPaths, sticky, caseSensitive, fallback };
}

const isWordChar = (ch) => /[A-Za-z0-9_]/.test(ch);
// After a root directory name, a path separator is fine; a file extension or suffix glued on is not.
const isSuffixWordChar = (ch) => /[A-Za-z0-9_.-]/.test(ch);

function findBestRootMatch(text, routing, allowedPeerId = null) {
  const raw = normalizeSlashes(text);
  if (!raw) return null;
  const haystack = routing.caseSensitive ? raw : raw.toLowerCase();
  let best = null;
  for (const project of routing.projects) {
    if (allowedPeerId && project.peerId !== allowedPeerId) continue;
    for (const root of project.roots) {
      const needle = routing.caseSensitive ? root : root.toLowerCase();
      let from = 0;
      while (from <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, from);
        if (idx < 0) break;
        const end = idx + needle.length;
        const prevOk = idx === 0 || !isWordChar(haystack[idx - 1]);
        const nextOk = end === haystack.length || haystack[end] === "/" || !isSuffixWordChar(haystack[end]);
        if (prevOk && nextOk) {
          const candidate = { project, rootLength: root.length, position: idx };
          if (!best || candidate.rootLength > best.rootLength
            || (candidate.rootLength === best.rootLength && candidate.position > best.position)) {
            best = candidate;
          }
        }
        from = idx + 1;
      }
    }
  }
  return best ? best.project : null;
}

/** Match a cwd directory itself against project roots (cwd === root or inside root). */
export function projectForCwd(cwd, routing) {
  if (!routing?.enabled || !cwd) return null;
  const raw = normalizeSlashes(cwd);
  if (!raw) return null;
  const target = routing.caseSensitive ? raw : raw.toLowerCase();
  let best = null;
  for (const project of routing.projects) {
    for (const root of project.roots) {
      const r = routing.caseSensitive ? root : root.toLowerCase();
      if (target === r || target.startsWith(`${r}/`)) {
        if (!best || root.length > best.length) best = { project, length: root.length };
      }
    }
  }
  return best ? best.project : null;
}

const partList = (message) => {
  if (Array.isArray(message.content)) return message.content;
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  return [];
};

const isToolOnlyMessage = (message) => {
  const parts = partList(message);
  return parts.length > 0 && parts.every((part) => part && part.type === "tool_result");
};

const isUserQueryStart = (message) => message?.role === "user" && !isToolOnlyMessage(message);

function textOfMessage(message) {
  return partList(message).map((part) => {
    if (typeof part === "string") return part;
    if (part?.type === "text" && typeof part.text === "string") return part.text;
    return "";
  }).filter(Boolean).join("\n");
}

function toolInputStrings(groupMessages) {
  const out = [];
  for (const message of groupMessages) {
    for (const part of partList(message)) {
      if (part?.type === "tool_use") {
        out.push(typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}));
      } else if (part?.type === "tool" && part.tool_name && part.tool_input !== undefined) {
        // Defensive support for legacy shape; cleaned captureMessages emits tool_use.
        out.push(typeof part.tool_input === "string" ? part.tool_input : JSON.stringify(part.tool_input ?? {}));
      }
    }
  }
  return out;
}

function resolveGroupPeer(groupMessages, cwd, currentSticky, routing) {
  // 1. Last tool call whose input names a configured project root (hard path evidence).
  const inputs = toolInputStrings(groupMessages);
  for (let i = inputs.length - 1; i >= 0; i -= 1) {
    const hit = findBestRootMatch(inputs[i], routing);
    if (hit) return { peer: hit.peerId, evidence: true };
  }
  // 2. Explicit project root path in user text (when enabled).
  if (routing.matchTextPaths) {
    const userText = groupMessages.filter((m) => m?.role === "user" && !isToolOnlyMessage(m)).map(textOfMessage).filter(Boolean).join("\n");
    if (userText) {
      const hit = findBestRootMatch(userText, routing);
      if (hit) return { peer: hit.peerId, evidence: true };
    }
  }
  // 3. Session stickiness: inherit the last evidence peer so bare follow-ups stay in project.
  if (routing.sticky && currentSticky && routing.projects.some((p) => p.peerId === currentSticky)) {
    return { peer: currentSticky, evidence: false };
  }
  // 4. Fallback policy ("cwd", "global", or explicit peerId).
  if (routing.fallback === "cwd") {
    const cwdHit = projectForCwd(cwd, routing);
    return { peer: cwdHit ? cwdHit.peerId : "", evidence: false };
  }
  if (routing.fallback !== "global") return { peer: routing.fallback, evidence: false };
  return { peer: "", evidence: false };
}

/**
 * Compute a deterministic peer plan for the new messages being appended to cursor.
 * Returns `turnPeers` aligned with `messages` (`""` = no explicit `peer_id`) and
 * `stickyAfter(count)` giving the sticky project peer after `count` messages.
 */
export function computeTurnPeerPlan(messages, { cwd = "", initialSticky = "", routing } = {}) {
  if (!routing?.enabled || !Array.isArray(messages) || messages.length === 0) {
    const baseSticky = typeof initialSticky === "string" ? initialSticky : "";
    return {
      enabled: Boolean(routing?.enabled),
      turnPeers: Array.isArray(messages) ? messages.map(() => "") : [],
      stickyAfter: () => baseSticky,
    };
  }
  const groups = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (i === 0 || isUserQueryStart(messages[i])) groups.push({ start: i, end: i + 1, messages: [messages[i]] });
    else {
      const group = groups[groups.length - 1];
      group.end = i + 1;
      group.messages.push(messages[i]);
    }
  }
  const turnPeers = new Array(messages.length).fill("");
  const stickyHistory = new Array(messages.length).fill("");
  let sticky = typeof initialSticky === "string" && routing.projects.some((p) => p.peerId === initialSticky) ? initialSticky : "";
  const initial = sticky;
  for (const group of groups) {
    const resolved = resolveGroupPeer(group.messages, cwd, sticky, routing);
    if (resolved.evidence && resolved.peer) sticky = resolved.peer;
    for (let i = group.start; i < group.end; i += 1) {
      turnPeers[i] = resolved.peer || "";
      stickyHistory[i] = sticky;
    }
  }
  return {
    enabled: true,
    turnPeers,
    stickyAfter: (count) => {
      if (count <= 0 || stickyHistory.length === 0) return initial;
      return stickyHistory[Math.min(count, stickyHistory.length) - 1];
    },
  };
}

/** Sanitized flow `child` key for one bucket's independent flow state & lock. */
export function bucketChildForPeer(peer) {
  return `ppr-${String(peer || "global").replace(/[^A-Za-z0-9._-]/g, "-")}`;
}

/** Candidate buckets: all configured project peers, an explicit fallback peerId if any, and the global "" bucket. */
export function projectBucketList(routing) {
  if (!routing?.enabled) return [];
  const out = [];
  for (const p of routing.projects || []) if (!out.includes(p.peerId)) out.push(p.peerId);
  if (routing.fallback && routing.fallback !== "global" && routing.fallback !== "cwd" && !out.includes(routing.fallback)) {
    out.push(routing.fallback);
  }
  if (!out.includes("")) out.push("");
  return out;
}

/**
 * Session-level `memory_policy` persisted at session creation:
 * - project peer bucket: `self` disabled so entities/preferences can never fall back to global
 *   self memory (server falls back to the sole peer in `allowed_peer_ids` instead);
 * - global "" bucket: `peer` disabled so unrouted messages can never be written to a peer.
 */
export function peerBucketMemoryPolicy(peer) {
  return peer
    ? { self: { enabled: false }, peer: { enabled: true } }
    : { self: { enabled: true }, peer: { enabled: false } };
}

/**
 * Wrap flow `decode` so it returns only turns belonging to `bucketPeer` while
 * keeping a global prefix cursor (`hashes` prefix of the canonical message list).
 * Advancing past `count` kept turns advances the global cursor just past that
 * `count`-th kept turn; interleaved turns of other buckets in between are left
 * behind only in THIS bucket's independent cursor, never in their own buckets'.
 */
export function wrapDecodeForBucket(baseDecode, bucketPeer) {
  return function bucketDecode(args) {
    const base = baseDecode(args);
    if (!base || !Array.isArray(base.turns) || base.turns.length === 0) return base;
    const globalIndices = [];
    const keptTurns = [];
    for (let i = 0; i < base.turns.length; i += 1) {
      const peer = base.turns[i].peer || "";
      if (peer === bucketPeer) {
        globalIndices.push(i);
        keptTurns.push(base.turns[i]);
      }
    }
    if (keptTurns.length === 0) {
      return { ...base, turns: [], cursorAfter: () => base.cursorAfter(0) };
    }
    return {
      ...base,
      turns: keptTurns,
      cursorAfter: (count) => {
        if (count <= 0) return base.cursorAfter(0);
        const index = globalIndices[Math.min(count, globalIndices.length) - 1];
        return base.cursorAfter(index + 1);
      },
    };
  };
}

/** Peer for the latest prompt during recall (`projectProfileRecall`), pure. */
export function resolvePromptPeer(promptText, cwd, routing) {
  if (!routing?.enabled) return "";
  if (promptText) {
    const hit = findBestRootMatch(promptText, routing);
    if (hit) return hit.peerId;
  }
  if (cwd) {
    const hit = projectForCwd(cwd, routing);
    if (hit) return hit.peerId;
  }
  return "";
}
