// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
import type { Connection } from "./credentials.mjs";

type Env = Record<string, string | undefined>;
type WarnOptions = { onWarn?: ((message: string) => void) | null };

export const DEFAULT_PROXY_TIMEOUT_MS: number;
export const MCP_PROXY_ENV_VARS: readonly string[];
export function forwardConnectionEnv(connection: Connection): Record<string, string>;
export function trimSlash(value?: unknown): string;
export function normalizeConfigPath(value?: unknown): string;
export function defaultCredentialPaths(env?: Env): string[];
export function resolveMcpActorPeerId(options?: {
  peerId?: string;
  recallPeerScope?: string;
} & WarnOptions): string;
export function parseExtraHeaders(raw?: unknown, options?: WarnOptions): Record<string, string>;

export interface McpProxyConfig {
  mcpUrl: string;
  apiKey: string;
  account: string;
  user: string;
  sendIdentityHeaders: boolean;
  peerId: string;
  userAgent: string;
  timeoutMs: number;
  debug: boolean;
  debugLogPath: string;
  credentialSource: string;
  credentialPath: string;
  watchedPaths: string[];
  extraHeaders: Record<string, string>;
}

export function buildMcpProxyConfig(options?: Partial<Omit<McpProxyConfig, "extraHeaders">> & {
  baseUrl?: string;
  extraHeaders?: Record<string, string> | null;
  env?: Env;
}): McpProxyConfig;

export function toMcpProxyConfig(
  cfg: Partial<Connection> & {
    recallPeerScope?: string;
    userAgent?: string;
    timeoutMs?: number;
    debug?: boolean;
    debugLogPath?: string;
  },
  options?: { env?: Env; peerId?: string; debug?: boolean; debugLogPath?: string },
): McpProxyConfig;
