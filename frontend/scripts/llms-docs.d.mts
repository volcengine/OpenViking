export interface BuildLlmsOptions {
  root?: string;
  siteOrigin?: string;
  base?: string;
}

export function buildLlmsArtifacts(
  options?: BuildLlmsOptions,
): Map<string, string>;

export function validateLlmsArtifacts(files: Map<string, string>): void;
