// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
export interface OvHttpConfig {
  baseUrl?: string;
  endpoint?: string;
  apiKey?: string;
  account?: string;
  user?: string;
  sendIdentityHeaders?: boolean;
  userAgent?: string;
  [key: string]: unknown;
}

export interface OvHttpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  actorPeerId?: string;
}

export interface OvHttpEnvelope {
  ok: boolean;
  status: number;
  result: any;
  error?: any;
  traceId?: string;
}

export function buildOvHeaders(
  cfg?: OvHttpConfig,
  options?: {
    actorPeerId?: string;
    identityHeaders?: boolean;
    extraHeaders?: Record<string, string>;
  },
): Record<string, string>;

export function createOvHttp(
  cfg?: OvHttpConfig,
  options?: {
    defaultTimeoutMs?: number;
    minTimeoutMs?: number;
    resolveActorPeerId?: () => string;
    identityHeaders?: boolean;
    extraHeaders?: Record<string, string>;
    requireJsonBody?: boolean;
  },
): (
  path: string,
  init?: RequestInit,
  options?: OvHttpRequestOptions,
) => Promise<OvHttpEnvelope>;
