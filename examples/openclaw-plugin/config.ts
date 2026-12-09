import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { getEnv } from "./runtime-utils.js";
import { resolveKnobs } from "./shared/config-schema.mjs";
import { buildUserAgent } from "./shared/credentials.mjs";
import { readPluginVersion } from "./services/setup/package-metadata.js";

export type OpenVikingSecretRef =
  | { source: "env"; id: string }
  | { source: "file"; id: string }
  | { source: "exec"; provider: string; id: string };

/** Accepted for upgrades only; none of these keys changes runtime behavior. */
export const RETIRED_CONFIG_KEYS = [
  "serverAuthMode",
  "targetUri",
  "commitTokenThresholdRatio",
  "commitRetentionMode",
  "commitKeepRecentCount",
  "recallTargetTypes",
  "recallResources",
  "recallMaxInjectedChars",
  "ingestReplyAssist",
  "ingestReplyAssistMinSpeakerTurns",
  "ingestReplyAssistMinChars",
  "ingestReplyAssistIgnoreSessionPatterns",
  "agentExperience",
  "logFindRequests",
  "traceRecall",
  "traceRecallPersist",
  "traceRecallDir",
  "traceRecallRetentionDays",
  "traceRecallLoadRecentDays",
  "traceRecallMaxEntries",
  "traceRecallMaxResultsPerSearch",
  "traceRecallPreviewChars",
  "traceRecallQueryMaxChars",
  "traceRecallQueryMaxDays",
  "traceRecallIncludeContentByDefault",
  "traceRecallIncludeRawUserPreview",
  "runtimeQueryConfigPath",
  "enableAddResourceTool",
  "enabledTools",
  "disabledTools",
] as const;

export type ParsedMemoryOpenVikingConfig = {
  mode: "remote";
  contextManagementMode: "native";
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  accountId: string;
  userId: string;
  peer_role: "none" | "sender" | "assistant";
  peer_prefix: string;
  timeoutMs: number;
  autoCapture: boolean;
  captureMode: "semantic" | "keyword";
  captureMaxLength: number;
  autoRecall: boolean;
  /** Count URI content delivered by prompt and tool paths. Default off. */
  recallTrackUsage: boolean;
  autoRecallTimeoutMs: number;
  recallCompress: "off" | "server" | "auto";
  recallLimit: number;
  recallScoreThreshold: number;
  recallMaxContentChars: number;
  recallPreferAbstract: boolean;
  recallTokenBudget: number;
  commitTokenThreshold: number;
  bypassSessionPatterns: string[];
  emitStandardDiagnostics: boolean;
  notices: string[];
};

export type MemoryOpenVikingConfig = Partial<Omit<ParsedMemoryOpenVikingConfig,
  "apiKey" | "peer_role" | "contextManagementMode" | "notices">> & {
  apiKey?: string | OpenVikingSecretRef;
  peer_role?: ParsedMemoryOpenVikingConfig["peer_role"] | "person";
  contextManagementMode?: "native" | "openviking";
} & Partial<Record<typeof RETIRED_CONFIG_KEYS[number], unknown>>;

const DEFAULT_BASE_URL = "http://127.0.0.1:1933";
const ACTIVE_CONFIG_KEYS = [
  "mode", "contextManagementMode", "baseUrl", "apiKey", "headers", "accountId", "userId",
  "peer_role", "peer_prefix", "timeoutMs", "autoCapture", "captureMode", "captureMaxLength",
  "autoRecall", "recallTrackUsage", "autoRecallTimeoutMs", "recallCompress", "recallLimit", "recallScoreThreshold",
  "recallMaxContentChars", "recallPreferAbstract", "recallTokenBudget", "commitTokenThreshold",
  "bypassSessionPatterns", "emitStandardDiagnostics",
];

function configNotices(cfg: Record<string, unknown>): string[] {
  const notices = RETIRED_CONFIG_KEYS.filter((key) => key in cfg).map((key) => {
    const guidance = ["enabledTools", "disabledTools", "enableAddResourceTool"].includes(key)
      ? ' Use OpenClaw tools.deny (for example ["openviking__forget"]) or mcp.servers.openviking.toolFilter.'
      : key.startsWith("commit") ? " OpenViking's server session policy now controls commits."
      : key.startsWith("traceRecall") || key === "runtimeQueryConfigPath" || key === "logFindRequests"
        ? " Use debug logs for diagnosis." : "";
    return `OpenViking config ${key} is retired and ignored.${guidance}`;
  });
  if (cfg.contextManagementMode === "openviking") {
    notices.push("OpenViking no longer manages history; OpenClaw's own compaction is used.");
  }
  if (cfg.peer_role === undefined) {
    notices.push('OpenViking peer_role now defaults to "sender", including owner messages. Set "none" explicitly to keep shared user memory.');
  }
  if (cfg.peer_role === "assistant") {
    notices.push("OpenViking assistant mode retains agent peers for recall and capture; MCP tools have no agent identity because OpenClaw's resolver does not provide it.");
  }
  return notices;
}

function resolveSecret(
  value: string | OpenVikingSecretRef | undefined | null,
  label: string,
): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") {
    throw new Error(
      `OpenViking ${label} must be a plain string or a SecretRef object ` +
        `({source:"env"|"file", id})`,
    );
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id) {
    throw new Error(`OpenViking ${label} SecretRef requires a non-empty string "id"`);
  }
  const id = obj.id;
  switch (obj.source) {
    case "env": {
      const envValue = getEnv(id);
      if (!envValue) {
        throw new Error(
          `OpenViking ${label} SecretRef env source: environment variable ${id} is not set or empty`,
        );
      }
      return envValue;
    }
    case "file": {
      const resolvedPath = expandHomeDir(id);
      try {
        const contents = readFileSync(resolvedPath, "utf8");
        return contents.trim();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `OpenViking ${label} SecretRef file source: cannot read ${resolvedPath} (${msg})`,
        );
      }
    }
    case "exec": {
      throw new Error(
        `OpenViking ${label} SecretRef exec source is not supported in the packaged plugin ` +
          `(marketplace install scanners block subprocess execution). Export the secret to an ` +
          `environment variable ({source:"env"}) or a file ({source:"file"}) instead, e.g. ` +
          `OPENVIKING_API_KEY=$(op read ${id}).`,
      );
    }
    default:
      throw new Error(
        `OpenViking ${label} SecretRef has unknown source "${String(
          (obj as Record<string, unknown>).source,
        )}". Supported: "env" | "file".`,
      );
  }
}

function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, envVar) => {
    const envValue = getEnv(envVar);
    if (!envValue) {
      throw new Error(`Environment variable ${envVar} is not set`);
    }
    return envValue;
  });
}

function expandHomeDir(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/")) {
    return `${homedir()}${value.slice(1)}`;
  }
  return value;
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function toStringArray(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return fallback;
}

function toStringRecord(value: unknown, label: string): Record<string, string> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    if (typeof val !== "string") {
      throw new Error(`${label}.${key} must be a string`);
    }
    out[key] = val;
  }
  return out;
}

function integer(value: unknown, fallback: number, min: number, max = Infinity): number {
  return Math.max(min, Math.min(max, Math.floor(toNumber(value, fallback))));
}

export const memoryOpenVikingConfigSchema = {
  parse(value: unknown): ParsedMemoryOpenVikingConfig {
    const cfg = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
    const allowed = new Set<string>([...ACTIVE_CONFIG_KEYS, ...RETIRED_CONFIG_KEYS]);
    const unknown = Object.keys(cfg).filter((key) => !allowed.has(key));
    if (unknown.length) throw new Error(`openviking config has unknown keys: ${unknown.join(", ")}`);
    if (cfg.contextManagementMode !== undefined && !["native", "openviking"].includes(String(cfg.contextManagementMode))) {
      throw new Error("contextManagementMode must be native or openviking");
    }
    const rawRole = typeof cfg.peer_role === "string" ? cfg.peer_role.trim().toLowerCase() : cfg.peer_role;
    const role = rawRole === "person" ? "sender" : rawRole === undefined ? "sender" : rawRole;
    if (!["none", "sender", "assistant"].includes(String(role))) {
      throw new Error('openviking peer_role must be "none", "assistant", or "sender" (legacy alias: "person")');
    }
    if (cfg.captureMode !== undefined && cfg.captureMode !== "semantic" && cfg.captureMode !== "keyword") {
      throw new Error('openviking captureMode must be "semantic" or "keyword"');
    }
    const rawCompress = String(getEnv("OPENVIKING_RECALL_COMPRESS") ?? cfg.recallCompress ?? "off").trim().toLowerCase();
    const compress = ["1", "true", "yes"].includes(rawCompress) ? "auto"
      : ["0", "false", "no"].includes(rawCompress) ? "off" : rawCompress;
    if (compress !== "off" && compress !== "server" && compress !== "auto") {
      throw new Error("openviking recallCompress must be server, auto or off (no local compressor)");
    }
    const rawApiKey = (cfg.apiKey ?? getEnv("OPENVIKING_API_KEY")) as string | OpenVikingSecretRef | undefined;
    const prefix = typeof cfg.peer_prefix === "string" ? cfg.peer_prefix.trim() : "";
    return {
      mode: "remote",
      contextManagementMode: "native",
      baseUrl: resolveEnvVars(typeof cfg.baseUrl === "string" ? cfg.baseUrl
        : getEnv("OPENVIKING_BASE_URL") || getEnv("OPENVIKING_URL") || DEFAULT_BASE_URL).replace(/\/+$/, ""),
      apiKey: resolveEnvVars(resolveSecret(rawApiKey, "config.apiKey")),
      headers: toStringRecord(cfg.headers, "openviking config headers"),
      accountId: typeof cfg.accountId === "string" && cfg.accountId.trim()
        ? cfg.accountId.trim() : getEnv("OPENVIKING_ACCOUNT_ID")?.trim() || "",
      userId: typeof cfg.userId === "string" && cfg.userId.trim()
        ? cfg.userId.trim() : getEnv("OPENVIKING_USER_ID")?.trim() || "",
      peer_role: role as ParsedMemoryOpenVikingConfig["peer_role"],
      peer_prefix: prefix === "default" ? "" : prefix,
      timeoutMs: integer(cfg.timeoutMs, 15000, 1000),
      autoCapture: cfg.autoCapture !== false,
      captureMode: cfg.captureMode === "keyword" ? "keyword" : "semantic",
      captureMaxLength: integer(cfg.captureMaxLength, 24000, 200, 200000),
      autoRecall: cfg.autoRecall !== false,
      recallTrackUsage: getEnv("OPENVIKING_RECALL_TRACK_USAGE")?.trim()
        ? ["true", "1", "yes", "on"].includes(getEnv("OPENVIKING_RECALL_TRACK_USAGE")!.trim().toLowerCase())
        : cfg.recallTrackUsage === true,
      autoRecallTimeoutMs: integer(cfg.autoRecallTimeoutMs, 15000, 1000, 300000),
      recallCompress: compress,
      recallLimit: integer(cfg.recallLimit, 6, 1),
      recallScoreThreshold: Math.min(1, Math.max(0, toNumber(cfg.recallScoreThreshold, 0.15))),
      recallMaxContentChars: integer(cfg.recallMaxContentChars, 5000, 50, 10000),
      recallPreferAbstract: cfg.recallPreferAbstract === true,
      recallTokenBudget: integer(cfg.recallTokenBudget, 2000, 200, 50000),
      commitTokenThreshold: integer(cfg.commitTokenThreshold, 100000, 1000, 1000000),
      bypassSessionPatterns: toStringArray(cfg.bypassSessionPatterns, []),
      emitStandardDiagnostics: cfg.emitStandardDiagnostics === true,
      notices: configNotices(cfg),
    };
  },
  uiHints: {
    baseUrl: { label: "OpenViking Base URL", placeholder: DEFAULT_BASE_URL },
    apiKey: { label: "OpenViking API Key", sensitive: true, placeholder: "${OPENVIKING_API_KEY}" },
    recallTrackUsage: { label: "Track URI Usage", help: "Count URI content delivered by prompt and tool paths. Off by default." },
    peer_role: { label: "Memory Scope", placeholder: "sender",
      help: '"sender" (default) isolates each sender; "none" shares user memory; "assistant" scopes recall and capture to the agent.' },
    peer_prefix: { label: "Peer Prefix", help: "Only used when Memory Scope is assistant. Prefix added to the peer id derived from the OpenClaw agent id." },
  },
};

/** OpenClaw owns settings and credentials; do not load ovcli.conf or workspace layers. */
export function toFlowConfig(parsed: ParsedMemoryOpenVikingConfig, stateDir?: string) {
  const { settings } = resolveKnobs({ harness: "openclaw", env: {} });
  const root = join(expandHomeDir(stateDir || getEnv("OPENCLAW_STATE_DIR") || join(homedir(), ".openclaw")), "openviking");
  const clientVersion = readPluginVersion();
  const { notices: _notices, ...active } = parsed;
  return {
    ...settings,
    ...active,
    harness: "openclaw",
    enabled: true,
    configured: Boolean(parsed.baseUrl),
    clientVersion,
    userAgent: buildUserAgent("openclaw", clientVersion),
    account: parsed.accountId,
    user: parsed.userId,
    sendIdentityHeaders: !parsed.apiKey || Boolean(parsed.accountId || parsed.userId),
    extraHeaders: parsed.headers,
    scoreThreshold: parsed.recallScoreThreshold,
    recallTimeoutMs: parsed.autoRecallTimeoutMs,
    recallPeerScope: "actor",
    recallLimitConfigured: true,
    recallRewrite: parsed.recallCompress,
    recallCompressTimeoutMs: Math.max(1000, parsed.autoRecallTimeoutMs - 10000),
    captureAssistantTurns: true,
    captureToolResults: true,
    captureTimeoutMs: Math.max(30000, parsed.timeoutMs * 2),
    hookStateDir: join(root, "hook-state"),
    pendingDir: join(root, "pending"),
    stateDir: join(root, "state"),
    debug: parsed.emitStandardDiagnostics || /^(1|true|yes)$/i.test(getEnv("OPENVIKING_DEBUG") || ""),
    debugLogPath: join(root, "debug.log"),
  };
}
