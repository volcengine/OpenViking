export function buildUserAgent(harness: string, version?: string): string;

export function readManifestVersion(manifest: string | URL): string;

export const CREDENTIAL_ENV_VARS: readonly string[];

export const CONNECTION_ENV_VARS: readonly string[];

export interface CredentialFiles {
  cliFile: Record<string, unknown>;
  cliPath: string;
  cliPathCandidate: string;
  ovFile: Record<string, unknown>;
  ovPath: string;
}

export function loadCredentialFiles(env?: Record<string, string | undefined>): CredentialFiles;

export interface ConnectionHostInput {
  apiKey?: string;
  account?: string;
  user?: string;
  baseUrl?: string;
  authMode?: string;
  peerId?: string;
}

export interface Connection extends CredentialFiles {
  harness: string;
  credentialSource: string;
  baseUrl: string;
  mcpUrl: string;
  apiKey: string;
  account: string;
  user: string;
  peerId: string;
  authMode: string;
  sendIdentityHeaders: boolean;
  hasApiKey: boolean;
  apiKeySource: string;
  credentialPath: string;
  connectionPath: string;
  connectionFields: string[];
  connectionCwd: string;
  connectionScope: string;
  connectionStateScope: string;
  sessionBound: boolean;
}

export function resolveConnection(
  harness: string,
  options?: {
    cwd?: string | null;
    sessionId?: string;
    bindSession?: boolean;
    env?: Record<string, string | undefined>;
    files?: CredentialFiles | null;
    hostInput?: ConnectionHostInput;
    rootKeyFallback?: boolean;
  },
): Connection;

export function buildProxyConnection(
  harness: string,
  options?: {
    cwd?: string | null;
    env?: Record<string, string | undefined>;
    manifestUrl?: string | URL;
    version?: string;
  },
): {
  harness: string;
  userAgent: string;
  baseUrl: string;
  mcpUrl: string;
  apiKey: string;
  account: string;
  user: string;
  peerId: string;
  authMode: string;
  sendIdentityHeaders: boolean;
  credentialSource: string;
  apiKeySource: string;
  credentialPath: string;
  connectionScope: string;
  hasApiKey: boolean;
  cliPath: string;
  ovPath: string;
  timeoutMs: number;
  debug: boolean;
  debugLogPath: string;
};
